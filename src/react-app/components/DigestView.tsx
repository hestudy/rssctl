import {
	AlertTriangle,
	BookOpen,
	Calendar,
	Check,
	CheckCheck,
	CheckCircle2,
	ChevronDown,
	Circle,
	Copy,
	ExternalLink,
	FileText,
	Flame,
	Globe,
	Layers,
	Loader2,
	Menu,
	Newspaper,
	RotateCw,
	Search,
	SlidersHorizontal,
	Sparkles,
	Star,
	Type,
	X,
	Zap,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AiContentType,
	DigestArticleContext,
	DigestDetail,
	DigestGenerateOptions,
	DigestHydratedArticle,
	DigestRecord,
	DigestScope,
	Folder,
	ReaderFontFamily,
	ReaderFontSize,
	ReaderLineHeight,
	ReaderPaperTheme,
	ReaderPreferences,
	ReaderWidth,
} from "../../shared/types";
import { formatRelativeTime } from "../lib/api";
import { renderInline, renderMarkdownToHtml } from "../lib/markdown";
import { loadReaderPreferences } from "../lib/reader-dom";
import { SegmentedControl } from "./ui";

export interface DigestViewProps {
	digests: DigestRecord[];
	selectedDate?: string | null;
	onSelectDate?: (date: string) => void;
	digestDetail?: DigestDetail | null;
	isLoading: boolean;
	isLoadingDetail?: boolean;
	isGenerating: boolean;
	isMarkingAllRead?: boolean;
	folders?: Folder[];
	defaultMinScore?: number;
	onGenerate: (options?: DigestGenerateOptions) => void;
	onMarkDigestRead?: (date: string) => void;
	onToggleArticleRead?: (article: DigestHydratedArticle) => void;
	onToggleArticleStar?: (article: DigestHydratedArticle) => void;
	onOpenMobileMenu: () => void;
	onOpenArticle?: (articleId: string, digestDate?: string) => void;
	onSelectArticle?: (articleId: string) => void;
	onOpenDigestArticle?: (articleId: string, context?: DigestArticleContext) => void;
}

const READER_PREFS_STORAGE_KEY = "cf-rss-reader-prefs";
const READER_PREFS_EVENT = "cf-rss-reader-prefs-changed";

const VALID_FONT_SIZES = new Set<ReaderFontSize>(["xs", "sm", "md", "lg", "xl"]);
const VALID_WIDTHS = new Set<ReaderWidth>(["narrow", "normal", "wide"]);
const VALID_PAPER_THEMES = new Set<ReaderPaperTheme>(["auto", "light", "sepia", "dark", "oled"]);
const VALID_LINE_HEIGHTS = new Set<ReaderLineHeight>(["compact", "normal", "relaxed"]);

const DIGEST_FONT_SIZE_MAP: Record<ReaderFontSize, string> = {
	xs: "0.8125rem",
	sm: "0.875rem",
	md: "0.9375rem",
	lg: "1.0625rem",
	xl: "1.1875rem",
};

const DIGEST_LINE_HEIGHT_MAP: Record<ReaderLineHeight, string> = {
	compact: "1.52",
	normal: "1.7",
	relaxed: "1.92",
};

const DIGEST_FONT_STACK: Record<ReaderFontFamily, string> = {
	sans: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
	serif: 'Georgia, "Times New Roman", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", serif',
};

const PAPER_THEME_OPTIONS: ReadonlyArray<{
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

const FONT_SIZE_OPTIONS: ReadonlyArray<{ value: ReaderFontSize; label: string }> = [
	{ value: "xs", label: "极小" },
	{ value: "sm", label: "偏小" },
	{ value: "md", label: "标准" },
	{ value: "lg", label: "偏大" },
	{ value: "xl", label: "特大" },
];

interface DigestViewSavedState {
	scrollTop: number;
	collapsedClusters: Record<number, boolean>;
	sourcesExpanded?: boolean;
}

const MAX_SAVED_DIGEST_STATES = 50;
const digestViewStateCache = new Map<string, DigestViewSavedState>();

function setDigestSavedState(digestId: string, patch: Partial<DigestViewSavedState>): void {
	const existing = digestViewStateCache.get(digestId) ?? {
		scrollTop: 0,
		collapsedClusters: {},
	};
	const next: DigestViewSavedState = {
		...existing,
		...patch,
	};
	digestViewStateCache.delete(digestId);
	digestViewStateCache.set(digestId, next);
	if (digestViewStateCache.size > MAX_SAVED_DIGEST_STATES) {
		const oldestKey = digestViewStateCache.keys().next().value;
		if (oldestKey) digestViewStateCache.delete(oldestKey);
	}
}

function loadDigestReaderPreferences(): ReaderPreferences {
	const base = loadReaderPreferences();
	if (typeof window === "undefined") {
		return {
			fontFamily: base.fontFamily,
			fontSize: base.fontSize,
			width: base.width,
			paperTheme: base.paperTheme,
			lineHeight: base.lineHeight,
		};
	}
	try {
		const raw = localStorage.getItem(READER_PREFS_STORAGE_KEY);
		if (!raw) return base;
		const parsed = JSON.parse(raw) as Partial<ReaderPreferences>;
		return {
			...parsed,
			fontFamily: parsed.fontFamily === "serif" ? "serif" : "sans",
			fontSize: parsed.fontSize && VALID_FONT_SIZES.has(parsed.fontSize) ? parsed.fontSize : base.fontSize,
			width: parsed.width && VALID_WIDTHS.has(parsed.width) ? parsed.width : base.width,
			paperTheme:
				parsed.paperTheme && VALID_PAPER_THEMES.has(parsed.paperTheme) ? parsed.paperTheme : base.paperTheme,
			lineHeight:
				parsed.lineHeight && VALID_LINE_HEIGHTS.has(parsed.lineHeight) ? parsed.lineHeight : base.lineHeight,
		};
	} catch {
		return base;
	}
}

function persistDigestReaderPreferences(patch: Partial<ReaderPreferences>): ReaderPreferences {
	const current = loadDigestReaderPreferences();
	const next: ReaderPreferences = { ...current, ...patch };
	if (typeof window !== "undefined") {
		try {
			const raw = localStorage.getItem(READER_PREFS_STORAGE_KEY);
			const existing = raw ? (JSON.parse(raw) as Partial<ReaderPreferences>) : {};
			const merged = { ...existing, ...next };
			localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify(merged));
			window.dispatchEvent(new CustomEvent(READER_PREFS_EVENT, { detail: merged }));
		} catch {
			// Ignore storage quota errors
		}
	}
	return next;
}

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

const INTERNAL_ARTICLE_HREF_RE = /^\/(?:digest\/([^/?#]+)\/)?articles\/([^/?#]+)$/;
const REF_TOKEN_SPLIT_RE = /(\[A\d+\])/gi;
const REF_CODE_RE = /^\[?(A(\d+))\]?$/i;

function stripLeadingH1(markdown: string): string {
	const normalized = markdown.replace(/\r\n?/g, "\n");
	return normalized.replace(/^\s*#\s+[^\n]+(?:\n+|$)/, "");
}

function isWeeklyDigestKey(date: string, editionType?: string): boolean {
	return editionType === "weekly" || /^\d{4}-W\d{2}$/i.test(date);
}

function getScoreTierClasses(score: number | null, isCustomPaper: boolean, isLightPaper: boolean): string {
	if (score === null) {
		return isCustomPaper
			? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-muted)]"
			: "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400";
	}
	if (score >= 5) {
		if (isCustomPaper && !isLightPaper) {
			return "border border-amber-400/40 bg-amber-500/20 text-amber-300";
		}
		return "border border-amber-300/90 bg-amber-50 text-amber-800 dark:border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-300";
	}
	if (score >= 4) {
		if (isCustomPaper && !isLightPaper) {
			return "border border-orange-400/40 bg-orange-500/20 text-orange-300";
		}
		return "border border-orange-200/90 bg-orange-50 text-orange-700 dark:border-orange-500/35 dark:bg-orange-500/18 dark:text-orange-300";
	}
	if (score >= 3) {
		return isCustomPaper
			? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-fg)]"
			: "border border-stone-200/80 bg-stone-100/90 text-stone-600 dark:border-stone-700 dark:bg-stone-800/80 dark:text-stone-300";
	}
	return isCustomPaper
		? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-muted)] opacity-80"
		: "border border-stone-200/60 bg-stone-50 text-stone-400 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-500";
}

function truncateText(text: string, maxLen: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxLen) return trimmed;
	return `${trimmed.slice(0, Math.max(1, maxLen - 1))}…`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
	if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to legacy execCommand fallback
		}
	}
	if (typeof document === "undefined") return false;
	try {
		const textarea = document.createElement("textarea");
		textarea.value = text;
		textarea.setAttribute("readonly", "true");
		textarea.style.position = "fixed";
		textarea.style.opacity = "0";
		textarea.style.pointerEvents = "none";
		document.body.appendChild(textarea);
		textarea.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(textarea);
		return ok;
	} catch {
		return false;
	}
}

function ArticleFavicon({ url, title }: { url: string | null; title: string }) {
	const [broken, setBroken] = useState(false);
	useEffect(() => {
		setBroken(false);
	}, [url]);

	if (url && !broken) {
		return (
			<img
				src={url}
				alt={title}
				loading="lazy"
				decoding="async"
				referrerPolicy="no-referrer"
				onError={() => setBroken(true)}
				className="h-4 w-4 shrink-0 rounded-sm object-cover ring-1 ring-black/5 dark:ring-white/10"
			/>
		);
	}
	return (
		<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-stone-200/80 text-stone-500 dark:bg-stone-800 dark:text-stone-400">
			<Globe className="h-2.5 w-2.5" />
		</span>
	);
}

function DigestGeneratingSkeleton({
	maxWidthClass,
	isCustomPaper,
}: {
	maxWidthClass: string;
	isCustomPaper: boolean;
}) {
	const strongBar = isCustomPaper ? "bg-[var(--reader-border)]" : "bg-stone-200/90 dark:bg-stone-800";
	const softBar = isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70";
	return (
		<div className={`mx-auto w-full ${maxWidthClass} pb-20 transition-[max-width] duration-200`}>
			<div
				className={`mb-6 flex items-center gap-2.5 rounded-xl border px-4 py-3 text-xs ${
					isCustomPaper
						? ""
						: "border-orange-200/80 bg-orange-50/70 text-orange-800 dark:border-orange-500/25 dark:bg-orange-950/30 dark:text-orange-200"
				}`}
				style={
					isCustomPaper
						? {
								backgroundColor: "var(--reader-surface)",
								borderColor: "var(--reader-border)",
								color: "var(--reader-fg)",
							}
						: undefined
				}
			>
				<Loader2
					className="h-4 w-4 shrink-0 animate-spin text-orange-500"
					style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
				/>
				<span className="font-medium">AI 正在筛选去重、归类主题脉络并撰写杂志级信息简报，请稍候…</span>
			</div>

			<div className="animate-pulse space-y-6">
				<div
					className={`space-y-3 border-b pb-5 ${isCustomPaper ? "" : "border-stone-200/70 dark:border-stone-800/80"}`}
					style={isCustomPaper ? { borderColor: "var(--reader-border)" } : undefined}
				>
					<div className="flex items-center gap-2">
						<div className={`h-5 w-24 rounded-full ${strongBar}`} />
						<div className={`h-5 w-16 rounded-full ${softBar}`} />
					</div>
					<div className={`h-8 w-4/5 rounded-lg ${strongBar}`} />
					<div className="flex flex-wrap items-center gap-3">
						<div className={`h-3.5 w-24 rounded ${strongBar}`} />
						<div className={`h-3.5 w-32 rounded ${softBar}`} />
						<div className={`h-3.5 w-28 rounded ${softBar}`} />
					</div>
				</div>

				<div
					className={`rounded-r-xl border-l-3 px-4 py-4 ${
						isCustomPaper ? "" : "border-orange-300/70 bg-stone-100/80 dark:border-orange-500/40 dark:bg-stone-900/60"
					}`}
					style={
						isCustomPaper
							? { backgroundColor: "var(--reader-surface)", borderLeftColor: "var(--reader-accent)" }
							: undefined
					}
				>
					<div className="space-y-2.5">
						<div className={`h-3.5 w-5/6 rounded ${strongBar}`} />
						<div className={`h-3.5 w-11/12 rounded ${strongBar} opacity-80`} />
						<div className={`h-3.5 w-2/3 rounded ${strongBar} opacity-65`} />
					</div>
				</div>

				<div className="grid gap-4">
					{Array.from({ length: 2 }).map((_, idx) => (
						<div
							key={idx}
							className={`space-y-3 rounded-2xl border p-5 ${
								isCustomPaper ? "" : "border-stone-200/75 bg-stone-50/50 dark:border-stone-800 dark:bg-stone-900/40"
							}`}
							style={
								isCustomPaper
									? { backgroundColor: "var(--reader-surface)", borderColor: "var(--reader-border)" }
									: undefined
							}
						>
							<div className={`h-4 w-1/3 rounded ${softBar}`} />
							<div className={`h-5 w-3/4 rounded ${strongBar}`} />
							<div className={`h-3.5 w-full rounded ${softBar}`} />
							<div className={`h-3.5 w-10/12 rounded ${softBar}`} />
						</div>
					))}
				</div>
			</div>
		</div>
	);
}

interface ResolvedRef {
	id: string;
	refLabel: string;
	article: DigestHydratedArticle | null;
}

export function DigestView({
	digests,
	selectedDate: controlledSelectedDate,
	onSelectDate,
	digestDetail,
	isLoading,
	isLoadingDetail = false,
	isGenerating,
	isMarkingAllRead = false,
	folders = [],
	defaultMinScore = 4,
	onGenerate,
	onMarkDigestRead,
	onToggleArticleRead,
	onToggleArticleStar,
	onOpenMobileMenu,
	onOpenArticle,
	onSelectArticle,
	onOpenDigestArticle,
}: DigestViewProps) {
	const [internalSelectedDate, setInternalSelectedDate] = useState<string | null>(null);
	const [readerPrefs, setReaderPrefs] = useState<ReaderPreferences>(() => loadDigestReaderPreferences());
	const [copied, setCopied] = useState(false);
	const [sourcesExpanded, setSourcesExpanded] = useState(false);
	const [archiveSearch, setArchiveSearch] = useState("");
	const [collapsedClusters, setCollapsedClusters] = useState<Record<number, boolean>>({});
	const [showTypographyPopover, setShowTypographyPopover] = useState(false);

	// Generation options popover state
	const [showGenOptions, setShowGenOptions] = useState(false);
	const [genWindowHours, setGenWindowHours] = useState<24 | 48 | 168>(24);
	const [genScope, setGenScope] = useState<DigestScope>("all");
	const [genFolderId, setGenFolderId] = useState<string>("");
	const [genFocusTopic, setGenFocusTopic] = useState("");
	const [genMinScore, setGenMinScore] = useState<number>(() =>
		defaultMinScore >= 3 && defaultMinScore <= 5 ? defaultMinScore : 4,
	);
	const [overwriteCurrentDate, setOverwriteCurrentDate] = useState(false);

	const copyTimerRef = useRef<number | null>(null);
	const genPopoverRef = useRef<HTMLDivElement | null>(null);
	const typoPopoverRef = useRef<HTMLDivElement | null>(null);
	const contentScrollRef = useRef<HTMLDivElement | null>(null);
	const activeDigestIdRef = useRef<string | null>(null);
	const isRestoringScrollRef = useRef(false);

	const effectiveSelectedDate = controlledSelectedDate !== undefined ? controlledSelectedDate : internalSelectedDate;

	const handleSelectDate = useCallback(
		(date: string) => {
			if (onSelectDate) {
				onSelectDate(date);
			} else {
				setInternalSelectedDate(date);
			}
		},
		[onSelectDate],
	);

	// Resolve current digest record from list or hydrated detail
	const currentListRecord = useMemo(() => {
		if (effectiveSelectedDate) {
			const exact = digests.find((d) => d.digest_date === effectiveSelectedDate);
			if (exact) return exact;
		}
		return digests[0] || null;
	}, [digests, effectiveSelectedDate]);

	const matchedDetail = useMemo(() => {
		if (!digestDetail) return null;
		if (!currentListRecord) return digestDetail;
		return digestDetail.digest_date === currentListRecord.digest_date ? digestDetail : null;
	}, [digestDetail, currentListRecord]);

	const current: DigestRecord | null = matchedDetail ?? currentListRecord;
	const contentJson = matchedDetail?.content_json ?? current?.content_json ?? null;
	const hasStructuredContent = Boolean(contentJson);
	const meta = matchedDetail?.meta ?? current?.meta ?? null;
	const hydratedArticles = matchedDetail?.articles ?? [];

	// Sync reader preferences if changed in same tab, another tab, or reader view
	useEffect(() => {
		const refreshPrefs = () => setReaderPrefs(loadDigestReaderPreferences());
		window.addEventListener(READER_PREFS_EVENT, refreshPrefs);
		window.addEventListener("storage", refreshPrefs);
		window.addEventListener("focus", refreshPrefs);
		return () => {
			window.removeEventListener(READER_PREFS_EVENT, refreshPrefs);
			window.removeEventListener("storage", refreshPrefs);
			window.removeEventListener("focus", refreshPrefs);
		};
	}, []);

	const updateReaderPref = useCallback((patch: Partial<ReaderPreferences>) => {
		const next = persistDigestReaderPreferences(patch);
		setReaderPrefs(next);
	}, []);

	// Sync defaultMinScore if settings arrive later
	useEffect(() => {
		if (defaultMinScore >= 3 && defaultMinScore <= 5) {
			setGenMinScore(defaultMinScore);
		}
	}, [defaultMinScore]);

	// Keep genFolderId valid when folders list updates
	useEffect(() => {
		if (genScope === "folder" && !genFolderId && folders.length > 0) {
			setGenFolderId(folders[0].id);
		}
	}, [genScope, genFolderId, folders]);

	// Close generation options popover on outside click / Escape
	useEffect(() => {
		if (!showGenOptions) return;
		const onMouseDown = (e: MouseEvent) => {
			if (genPopoverRef.current && !genPopoverRef.current.contains(e.target as Node)) {
				setShowGenOptions(false);
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				setShowGenOptions(false);
			}
		};
		document.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [showGenOptions]);

	// Close typography popover on outside click / Escape
	useEffect(() => {
		if (!showTypographyPopover) return;
		const onMouseDown = (e: MouseEvent) => {
			if (typoPopoverRef.current && !typoPopoverRef.current.contains(e.target as Node)) {
				setShowTypographyPopover(false);
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				setShowTypographyPopover(false);
			}
		};
		document.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [showTypographyPopover]);

	// Restore or reset per-digest view state (scroll position, collapsed clusters, sources strip)
	const currentDigestId = current?.id ?? null;
	useEffect(() => {
		activeDigestIdRef.current = currentDigestId;
		setCopied(false);
		const saved = currentDigestId ? digestViewStateCache.get(currentDigestId) : undefined;
		setCollapsedClusters(saved ? { ...saved.collapsedClusters } : {});
		setSourcesExpanded(saved?.sourcesExpanded !== undefined ? saved.sourcesExpanded : !hasStructuredContent);

		const targetTop = saved?.scrollTop ?? 0;
		isRestoringScrollRef.current = true;
		const frameId = window.requestAnimationFrame(() => {
			if (contentScrollRef.current) {
				contentScrollRef.current.scrollTop = targetTop;
			}
			window.requestAnimationFrame(() => {
				isRestoringScrollRef.current = false;
			});
		});
		return () => {
			window.cancelAnimationFrame(frameId);
			isRestoringScrollRef.current = false;
		};
	}, [currentDigestId, current?.digest_date, hasStructuredContent]);

	// Persist scroll position on scroll and unmount
	const handleContentScroll = useCallback(() => {
		if (isRestoringScrollRef.current) return;
		const id = activeDigestIdRef.current;
		const scroller = contentScrollRef.current;
		if (!id || !scroller) return;
		setDigestSavedState(id, { scrollTop: scroller.scrollTop });
	}, []);

	useEffect(() => {
		const scroller = contentScrollRef.current;
		return () => {
			const id = activeDigestIdRef.current;
			if (id && scroller && scroller.scrollTop > 0) {
				setDigestSavedState(id, { scrollTop: scroller.scrollTop });
			}
		};
	}, []);

	const updateCollapsedClusters = useCallback(
		(updater: (prev: Record<number, boolean>) => Record<number, boolean>) => {
			setCollapsedClusters((prev) => {
				const next = updater(prev);
				const id = activeDigestIdRef.current;
				if (id) setDigestSavedState(id, { collapsedClusters: next });
				return next;
			});
		},
		[],
	);

	const toggleSourcesExpanded = useCallback(() => {
		setSourcesExpanded((prev) => {
			const next = !prev;
			const id = activeDigestIdRef.current;
			if (id) setDigestSavedState(id, { sourcesExpanded: next });
			return next;
		});
	}, []);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) {
				window.clearTimeout(copyTimerRef.current);
			}
		};
	}, []);

	// Build article lookup maps for [A1..An] and article_id resolution
	const { articleById, articleByIndex, orderedArticleIds } = useMemo(() => {
		const byId = new Map<string, DigestHydratedArticle>();
		for (const a of hydratedArticles) {
			byId.set(a.id, a);
		}
		const ids =
			current?.article_ids && current.article_ids.length > 0
				? current.article_ids
				: hydratedArticles.map((a) => a.id);
		const byIndex = new Map<number, DigestHydratedArticle>();
		ids.forEach((id, idx) => {
			const found = byId.get(id) ?? hydratedArticles[idx];
			if (found) byIndex.set(idx + 1, found);
		});
		return { articleById: byId, articleByIndex: byIndex, orderedArticleIds: ids };
	}, [hydratedArticles, current?.article_ids]);

	const resolveRef = useCallback(
		(ref?: string, articleId?: string): ResolvedRef | null => {
			if (articleId) {
				const article = articleById.get(articleId) ?? null;
				const idx = orderedArticleIds.indexOf(articleId);
				const refLabel = ref?.replace(/^\[|\]$/g, "") || (idx >= 0 ? `A${idx + 1}` : "原文");
				return { id: articleId, refLabel, article };
			}
			if (ref) {
				const m = REF_CODE_RE.exec(ref.trim());
				if (m) {
					const num = Number.parseInt(m[2], 10);
					if (Number.isFinite(num) && num >= 1) {
						const article = articleByIndex.get(num) ?? null;
						const id = article?.id ?? orderedArticleIds[num - 1];
						if (id) {
							return { id, refLabel: `A${num}`, article };
						}
					}
				}
			}
			return null;
		},
		[articleById, articleByIndex, orderedArticleIds],
	);

	const resolveRefList = useCallback(
		(refs?: string[], ids?: string[]): ResolvedRef[] => {
			const out: ResolvedRef[] = [];
			const seen = new Set<string>();
			const maxLen = Math.max(refs?.length ?? 0, ids?.length ?? 0);
			for (let i = 0; i < maxLen; i++) {
				const resolved = resolveRef(refs?.[i], ids?.[i]);
				if (resolved && !seen.has(resolved.id)) {
					seen.add(resolved.id);
					out.push(resolved);
				}
			}
			return out;
		},
		[resolveRef],
	);

	// Compute live unread count from hydrated articles when available
	const unreadCount = useMemo(() => {
		if (hydratedArticles.length > 0) {
			return hydratedArticles.filter((a) => !a.is_read).length;
		}
		if (typeof matchedDetail?.unread_count === "number") return matchedDetail.unread_count;
		if (typeof current?.unread_count === "number") return current.unread_count;
		return undefined;
	}, [hydratedArticles, matchedDetail?.unread_count, current?.unread_count]);

	const folderNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const f of folders) {
			map.set(f.id, f.name);
		}
		return map;
	}, [folders]);

	// Filtered archive digests for sidebar search
	const filteredDigests = useMemo(() => {
		const q = archiveSearch.trim().toLowerCase();
		if (!q) return digests;
		return digests.filter((d) => {
			const haystacks = [
				d.digest_date,
				d.title,
				d.meta?.lead_headline ?? "",
				d.meta?.focus_topic ?? "",
				...(d.meta?.top_tags ?? []),
			];
			return haystacks.some((h) => h.toLowerCase().includes(q));
		});
	}, [digests, archiveSearch]);

	const displayHeadline =
		contentJson?.headline ||
		meta?.lead_headline ||
		current?.title ||
		(current ? `${current.digest_date} 每日简报` : "AI 每日简报");

	// Legacy Markdown fallback HTML (stripped of duplicate leading H1)
	const renderedFallbackHtml = useMemo(() => {
		if (contentJson || !current?.content_md) return "";
		const cleaned = stripLeadingH1(current.content_md);
		return renderMarkdownToHtml(cleaned);
	}, [contentJson, current?.content_md]);

	const canOpenArticle = Boolean(onOpenDigestArticle || onOpenArticle || onSelectArticle);

	const openArticle = useCallback(
		(articleId: string, context?: DigestArticleContext) => {
			const id = activeDigestIdRef.current;
			const scroller = contentScrollRef.current;
			if (id && scroller) {
				setDigestSavedState(id, { scrollTop: scroller.scrollTop });
			}
			const resolvedContext: DigestArticleContext | undefined =
				context ?? (current ? { digestId: current.id, digestDate: current.digest_date } : undefined);
			if (onOpenDigestArticle) {
				onOpenDigestArticle(articleId, resolvedContext);
			} else if (onOpenArticle) {
				onOpenArticle(articleId, resolvedContext?.digestDate ?? current?.digest_date);
			} else if (onSelectArticle) {
				onSelectArticle(articleId);
			}
		},
		[onOpenDigestArticle, onOpenArticle, onSelectArticle, current],
	);

	const handleMarkdownClick = useCallback(
		(e: React.MouseEvent<HTMLDivElement>) => {
			if (!canOpenArticle) return;
			const anchor = (e.target as HTMLElement | null)?.closest("a");
			if (!anchor) return;
			const rawHref = anchor.getAttribute("href");
			if (!rawHref) return;
			const match = INTERNAL_ARTICLE_HREF_RE.exec(rawHref.trim());
			if (!match) return;
			e.preventDefault();
			const linkDate = match[1] ? decodeURIComponent(match[1]) : current?.digest_date;
			const linkArticleId = decodeURIComponent(match[2]);
			if (linkArticleId) {
				openArticle(linkArticleId, {
					digestId: current?.id,
					digestDate: linkDate,
				});
			}
		},
		[canOpenArticle, openArticle, current?.id, current?.digest_date],
	);

	const handleCopyMarkdown = async () => {
		if (!current) return;
		const body = current.content_md || "";
		const fullMarkdown =
			displayHeadline && !body.trimStart().startsWith("# ") ? `# ${displayHeadline}\n\n${body}` : body;
		const ok = await copyTextToClipboard(fullMarkdown);
		if (!ok) return;
		setCopied(true);
		if (copyTimerRef.current !== null) {
			window.clearTimeout(copyTimerRef.current);
		}
		copyTimerRef.current = window.setTimeout(() => {
			setCopied(false);
			copyTimerRef.current = null;
		}, 1800);
	};

	const buildGenerateOptions = useCallback(
		(overrides?: Partial<DigestGenerateOptions>): DigestGenerateOptions => {
			const windowHours = overrides?.window_hours ?? genWindowHours;
			const editionType = overrides?.edition_type ?? (windowHours === 168 ? "weekly" : "daily");
			const scope = overrides?.scope ?? genScope;
			const focus = (overrides?.focus_topic ?? genFocusTopic).trim();
			const options: DigestGenerateOptions = {
				window_hours: windowHours,
				edition_type: editionType,
				scope,
				min_score: overrides?.min_score ?? genMinScore,
			};
			if (scope === "folder" && (overrides?.folder_id || genFolderId)) {
				options.folder_id = overrides?.folder_id || genFolderId;
			}
			if (focus) {
				options.focus_topic = focus;
			}
			if (overrides?.date) {
				options.date = overrides.date;
			} else if (overwriteCurrentDate && current?.digest_date && editionType === "daily") {
				options.date = current.digest_date;
			}
			return options;
		},
		[genWindowHours, genScope, genFolderId, genFocusTopic, genMinScore, overwriteCurrentDate, current?.digest_date],
	);

	const handleSubmitCustomGenerate = () => {
		setShowGenOptions(false);
		onGenerate(buildGenerateOptions());
	};

	const handleRetryCurrentDigest = () => {
		if (!current) {
			onGenerate();
			return;
		}
		const retryOptions: DigestGenerateOptions = {
			date: current.digest_date,
		};
		if (meta?.window_hours === 24 || meta?.window_hours === 48 || meta?.window_hours === 168) {
			retryOptions.window_hours = meta.window_hours;
		}
		if (meta?.edition_type) retryOptions.edition_type = meta.edition_type;
		if (meta?.scope) retryOptions.scope = meta.scope;
		if (meta?.folder_id) retryOptions.folder_id = meta.folder_id;
		if (meta?.focus_topic) retryOptions.focus_topic = meta.focus_topic;
		onGenerate(retryOptions);
	};

	const handleJumpToCluster = (idx: number) => {
		updateCollapsedClusters((prev) => (prev[idx] ? { ...prev, [idx]: false } : prev));
		window.requestAnimationFrame(() => {
			const el = document.getElementById(`digest-cluster-${idx}`);
			el?.scrollIntoView({ behavior: "smooth", block: "start" });
		});
	};

	const paperTheme = readerPrefs.paperTheme ?? "auto";
	const isCustomPaper = paperTheme !== "auto";
	const isLightPaper = paperTheme === "light" || paperTheme === "sepia";
	const fontFamily = readerPrefs.fontFamily ?? "sans";
	const fontSize = readerPrefs.fontSize ?? "md";
	const lineHeight = readerPrefs.lineHeight ?? "normal";
	const width = readerPrefs.width ?? "normal";
	const paperSurfaceClass = `reader-paper-${paperTheme}`;
	const fontFamilyClass = fontFamily === "serif" ? "reader-font-serif" : "reader-font-sans";
	const maxWidthClass =
		width === "narrow" ? "max-w-[640px]" : width === "wide" ? "max-w-[860px]" : "max-w-[740px]";
	const proseClasses = [
		"article-prose",
		`reader-size-${fontSize}`,
		fontFamilyClass,
		`prose-lh-${lineHeight}`,
	]
		.filter(Boolean)
		.join(" ");

	const digestTypographyStyle = useMemo(
		() =>
			({
				"--digest-font-size": DIGEST_FONT_SIZE_MAP[fontSize],
				"--digest-line-height": DIGEST_LINE_HEIGHT_MAP[lineHeight],
				fontFamily: DIGEST_FONT_STACK[fontFamily],
			}) as React.CSSProperties,
		[fontSize, lineHeight, fontFamily],
	);

	const titleFontClass = fontFamily === "serif" ? "font-serif" : "";

	const cardSurfaceStyle: React.CSSProperties | undefined = isCustomPaper
		? {
				backgroundColor: "var(--reader-surface)",
				borderColor: "var(--reader-border)",
				color: "var(--reader-fg)",
			}
		: undefined;

	const mutedStyle: React.CSSProperties | undefined = isCustomPaper
		? { color: "var(--reader-muted)" }
		: undefined;

	const headingStyle: React.CSSProperties | undefined = isCustomPaper
		? { color: "var(--reader-heading)" }
		: undefined;

	const hasCustomGenSettings =
		genWindowHours !== 24 || genScope !== "all" || genFocusTopic.trim().length > 0 || genMinScore !== defaultMinScore;

	const sourceStripArticles = hydratedArticles;
	const showSourceStrip = Boolean(
		canOpenArticle && (sourceStripArticles.length > 0 || orderedArticleIds.length > 0),
	);

	// Edition badge descriptor
	const editionBadge = useMemo(() => {
		if (!current) return null;
		const weekly = isWeeklyDigestKey(current.digest_date, meta?.edition_type) || meta?.window_hours === 168;
		if (weekly) {
			return {
				label: "7d 周报",
				cls:
					isCustomPaper && !isLightPaper
						? "border border-violet-400/35 bg-violet-500/20 text-violet-300"
						: "bg-violet-50 text-violet-700 ring-1 ring-violet-200/80 dark:bg-violet-500/15 dark:text-violet-300 dark:ring-violet-500/30",
			};
		}
		if (meta?.window_hours === 48) {
			return {
				label: "48h 精选",
				cls:
					isCustomPaper && !isLightPaper
						? "border border-sky-400/35 bg-sky-500/20 text-sky-300"
						: "bg-sky-50 text-sky-700 ring-1 ring-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:ring-sky-500/30",
			};
		}
		return {
			label: "24h 日报",
			cls: isCustomPaper
				? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-muted)]"
				: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
		};
	}, [current, meta?.edition_type, meta?.window_hours, isCustomPaper, isLightPaper]);

	// Render overview text with inline clickable [A1] citation pills
	const renderOverviewText = (text: string, itemRefs?: string[], itemIds?: string[]) => {
		const parts = text.split(REF_TOKEN_SPLIT_RE);
		const usedInlineIds = new Set<string>();
		const resolvedList = resolveRefList(itemRefs, itemIds);

		const inlineNodes = parts.map((part, idx) => {
			if (REF_CODE_RE.test(part)) {
				const resolved = resolveRef(part);
				if (resolved) {
					usedInlineIds.add(resolved.id);
					const title = resolved.article
						? resolved.article.title_zh || resolved.article.title
						: resolved.refLabel;
					return (
						<button
							key={`ref-${idx}`}
							type="button"
							onClick={() => openArticle(resolved.id)}
							title={title}
							className={`mx-0.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline text-[11px] font-semibold transition active:scale-[0.97] ${
								isCustomPaper
									? "border border-[var(--reader-border)] bg-[var(--reader-bg)] text-[var(--reader-accent)] hover:opacity-85"
									: "bg-orange-100/90 text-orange-800 hover:bg-orange-200/90 dark:bg-orange-500/20 dark:text-orange-300 dark:hover:bg-orange-500/30"
							}`}
						>
							<span className="tabular-nums">{resolved.refLabel}</span>
							{resolved.article?.feed_title && (
								<span className="max-w-[96px] truncate font-normal opacity-80">
									· {resolved.article.feed_title}
								</span>
							)}
						</button>
					);
				}
			}
			return <span key={`txt-${idx}`} dangerouslySetInnerHTML={{ __html: renderInline(part) }} />;
		});

		const trailingRefs = resolvedList.filter((r) => !usedInlineIds.has(r.id));

		return (
			<div className="space-y-1.5">
				<p className="text-[var(--digest-font-size)] leading-[var(--digest-line-height)]">{inlineNodes}</p>
				{trailingRefs.length > 0 && (
					<div className="flex flex-wrap gap-1.5">
						{trailingRefs.map((ref) => {
							const title = ref.article ? ref.article.title_zh || ref.article.title : ref.refLabel;
							return (
								<button
									key={ref.id}
									type="button"
									onClick={() => openArticle(ref.id)}
									title={title}
									className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition active:scale-[0.97] ${
										isCustomPaper
											? "border-[var(--reader-border)] bg-[var(--reader-bg)] text-[var(--reader-fg)] hover:opacity-85"
											: "border-orange-200/80 bg-white/90 text-stone-700 hover:border-orange-300 hover:text-orange-700 dark:border-orange-500/25 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-orange-400/50 dark:hover:text-orange-300"
									}`}
								>
									<span className="shrink-0 font-semibold text-orange-600 tabular-nums dark:text-orange-400">
										{ref.refLabel}
									</span>
									<span className="max-w-[200px] truncate">{truncateText(title, 30)}</span>
									{ref.article?.is_read && (
										<Check className="h-2.5 w-2.5 shrink-0 text-emerald-500" aria-label="已读" />
									)}
								</button>
							);
						})}
					</div>
				)}
			</div>
		);
	};

	return (
		<div className="flex flex-1 flex-col overflow-hidden bg-white dark:bg-stone-950">
			{/* Top Header Bar (fixed 56px datum height) */}
			<header className="safe-top relative z-30 shrink-0 border-b border-stone-200/80 bg-white/85 backdrop-blur-md dark:border-stone-800/80 dark:bg-stone-950/85">
				<div className="flex h-14 items-center justify-between gap-3 px-4 sm:px-5">
					<div className="flex min-w-0 items-center gap-2.5">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<Newspaper className="h-4.5 w-4.5 shrink-0 text-orange-500" />
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							AI 每日简报
						</h2>
						{current && (
							<span className="hidden rounded-md bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-500 tabular-nums md:inline-block dark:bg-stone-800/90 dark:text-stone-400">
								{current.digest_date}
							</span>
						)}
					</div>

					<div className="flex shrink-0 items-center gap-2">
						{/* Inline Reading Typography Quick Control */}
						<div className="relative" ref={typoPopoverRef}>
							<button
								type="button"
								onClick={() => {
									setShowGenOptions(false);
									setShowTypographyPopover((v) => !v);
								}}
								aria-expanded={showTypographyPopover}
								aria-label="调整简报阅读排版"
								title="调整纸张、字体与字号"
								className={`flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition active:scale-[0.97] ${
									showTypographyPopover
										? "border-orange-300 bg-orange-50/90 text-orange-700 dark:border-orange-500/40 dark:bg-orange-950/40 dark:text-orange-300"
										: "border-stone-200/90 bg-white text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
								}`}
							>
								<Type className="h-3.5 w-3.5" />
								<span className="hidden lg:inline">排版</span>
							</button>

							{showTypographyPopover && (
								<div className="anim-popover-enter absolute top-full right-0 z-40 mt-2 w-[280px] origin-top-right rounded-2xl border border-stone-200/90 bg-white/98 p-3.5 shadow-xl backdrop-blur-md sm:w-[300px] dark:border-stone-800 dark:bg-stone-900/98">
									<div className="mb-3 flex items-center justify-between">
										<div className="flex items-center gap-1.5 text-xs font-bold text-stone-900 dark:text-stone-100">
											<Type className="h-3.5 w-3.5 text-orange-500" />
											<span>阅读排版（与正文同步）</span>
										</div>
										<button
											type="button"
											onClick={() => setShowTypographyPopover(false)}
											aria-label="关闭排版面板"
											className="flex h-6 w-6 items-center justify-center rounded-md text-stone-400 hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
										>
											<X className="h-3.5 w-3.5" />
										</button>
									</div>

									<div className="space-y-3 text-xs">
										<div>
											<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">纸张主题</div>
											<div className="grid grid-cols-5 gap-1.5">
												{PAPER_THEME_OPTIONS.map((opt) => {
													const active = paperTheme === opt.value;
													return (
														<button
															key={opt.value}
															type="button"
															onClick={() => updateReaderPref({ paperTheme: opt.value })}
															className={`flex flex-col items-center gap-1 rounded-lg border py-1.5 text-[10.5px] font-medium transition active:scale-[0.97] ${
																active
																	? "border-orange-500 bg-orange-50/70 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300"
																	: "border-stone-200/90 text-stone-600 hover:border-stone-300 dark:border-stone-700 dark:text-stone-300"
															}`}
														>
															<span
																className={`h-4 w-4 rounded-full border border-stone-300/80 shadow-2xs dark:border-stone-600 ${opt.swatchClass}`}
															/>
															<span>{opt.label}</span>
														</button>
													);
												})}
											</div>
										</div>

										<div>
											<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字号</div>
											<SegmentedControl<ReaderFontSize>
												ariaLabel="简报字号"
												size="xs"
												value={fontSize}
												onChange={(val) => updateReaderPref({ fontSize: val })}
												options={FONT_SIZE_OPTIONS}
											/>
										</div>

										<div className="grid grid-cols-2 gap-2">
											<div>
												<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字体</div>
												<SegmentedControl<ReaderFontFamily>
													ariaLabel="简报字体"
													size="xs"
													value={fontFamily}
													onChange={(val) => updateReaderPref({ fontFamily: val })}
													options={[
														{ value: "sans", label: "无衬线" },
														{ value: "serif", label: "衬线" },
													]}
												/>
											</div>
											<div>
												<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">行距</div>
												<SegmentedControl<ReaderLineHeight>
													ariaLabel="简报行距"
													size="xs"
													value={lineHeight}
													onChange={(val) => updateReaderPref({ lineHeight: val })}
													options={[
														{ value: "compact", label: "紧凑" },
														{ value: "normal", label: "舒适" },
														{ value: "relaxed", label: "宽松" },
													]}
												/>
											</div>
										</div>

										<div>
											<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">栏宽</div>
											<SegmentedControl<ReaderWidth>
												ariaLabel="简报栏宽"
												size="xs"
												value={width}
												onChange={(val) => updateReaderPref({ width: val })}
												options={[
													{ value: "narrow", label: "窄栏" },
													{ value: "normal", label: "标准" },
													{ value: "wide", label: "宽栏" },
												]}
											/>
										</div>
									</div>
								</div>
							)}
						</div>

						{/* Generation Options Popover Trigger */}
						<div className="relative" ref={genPopoverRef}>
							<button
								type="button"
								onClick={() => {
									setShowTypographyPopover(false);
									setShowGenOptions((v) => !v);
								}}
								disabled={isGenerating}
								aria-expanded={showGenOptions}
								aria-label="配置简报生成选项"
								className={`flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
									showGenOptions || hasCustomGenSettings
										? "border-orange-300 bg-orange-50/90 text-orange-700 dark:border-orange-500/40 dark:bg-orange-950/40 dark:text-orange-300"
										: "border-stone-200/90 bg-white text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
								}`}
							>
								<SlidersHorizontal className="h-3.5 w-3.5" />
								<span className="hidden sm:inline">生成选项</span>
								{hasCustomGenSettings && (
									<span className="h-1.5 w-1.5 rounded-full bg-orange-500" aria-hidden="true" />
								)}
							</button>

							{showGenOptions && (
								<div className="anim-popover-enter absolute top-full right-0 z-40 mt-2 w-[310px] origin-top-right rounded-2xl border border-stone-200/90 bg-white/98 p-4 shadow-xl backdrop-blur-md sm:w-[340px] dark:border-stone-800 dark:bg-stone-900/98">
									<div className="mb-3 flex items-center justify-between">
										<div className="flex items-center gap-1.5 text-xs font-bold text-stone-900 dark:text-stone-100">
											<Sparkles className="h-3.5 w-3.5 text-orange-500" />
											<span>定制生成简报</span>
										</div>
										<button
											type="button"
											onClick={() => setShowGenOptions(false)}
											aria-label="关闭选项面板"
											className="flex h-6 w-6 items-center justify-center rounded-md text-stone-400 hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
										>
											<X className="h-3.5 w-3.5" />
										</button>
									</div>

									<div className="space-y-3.5 text-xs">
										{/* Time Window */}
										<div>
											<label className="mb-1.5 block font-medium text-stone-500 dark:text-stone-400">
												时间窗口
											</label>
											<SegmentedControl<"24" | "48" | "168">
												ariaLabel="简报时间窗口"
												value={String(genWindowHours) as "24" | "48" | "168"}
												onChange={(val) => setGenWindowHours(Number(val) as 24 | 48 | 168)}
												options={[
													{ value: "24", label: "24h 日报" },
													{ value: "48", label: "48h 精选" },
													{ value: "168", label: "7d 周报" },
												]}
											/>
										</div>

										{/* Scope */}
										<div>
											<label className="mb-1.5 block font-medium text-stone-500 dark:text-stone-400">
												收录范围
											</label>
											<SegmentedControl<DigestScope>
												ariaLabel="简报收录范围"
												value={genScope}
												onChange={(val) => setGenScope(val)}
												options={[
													{ value: "all", label: "全部" },
													{ value: "unread", label: "仅未读" },
													{ value: "folder", label: "指定分组", disabled: folders.length === 0 },
												]}
											/>
											{genScope === "folder" && folders.length > 0 && (
												<select
													value={genFolderId}
													onChange={(e) => setGenFolderId(e.target.value)}
													aria-label="选择分组"
													className="mt-2 h-8 w-full rounded-lg border border-stone-200 bg-stone-50/70 px-2.5 text-xs text-stone-800 outline-none focus:border-orange-400 focus:bg-white dark:border-stone-700 dark:bg-stone-800/80 dark:text-stone-200 dark:focus:border-orange-500"
												>
													{folders.map((folder) => (
														<option key={folder.id} value={folder.id}>
															{folder.name}
														</option>
													))}
												</select>
											)}
										</div>

										{/* Min Score */}
										<div>
											<label className="mb-1.5 block font-medium text-stone-500 dark:text-stone-400">
												最低评分门槛
											</label>
											<SegmentedControl<"3" | "4" | "5">
												ariaLabel="最低评分门槛"
												value={String(genMinScore) as "3" | "4" | "5"}
												onChange={(val) => setGenMinScore(Number(val))}
												options={[
													{ value: "3", label: "3★+" },
													{ value: "4", label: "4★+ 推荐" },
													{ value: "5", label: "仅 5★" },
												]}
											/>
										</div>

										{/* Focus Topic */}
										<div>
											<label
												htmlFor="digest-focus-topic"
												className="mb-1.5 block font-medium text-stone-500 dark:text-stone-400"
											>
												聚焦主题（可选）
											</label>
											<div className="relative">
												<input
													id="digest-focus-topic"
													type="text"
													maxLength={120}
													value={genFocusTopic}
													onChange={(e) => setGenFocusTopic(e.target.value)}
													placeholder="例如：AI Agent、Cloudflare、Rust…"
													className="h-8 w-full rounded-lg border border-stone-200 bg-stone-50/70 pr-7 pl-2.5 text-xs text-stone-800 placeholder-stone-400 outline-none focus:border-orange-400 focus:bg-white dark:border-stone-700 dark:bg-stone-800/80 dark:text-stone-100 dark:placeholder-stone-500 dark:focus:border-orange-500"
												/>
												{genFocusTopic && (
													<button
														type="button"
														onClick={() => setGenFocusTopic("")}
														aria-label="清空聚焦主题"
														className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-stone-400 hover:text-stone-700 dark:hover:text-stone-200"
													>
														<X className="h-3 w-3" />
													</button>
												)}
											</div>
										</div>

										{/* Option to regenerate currently selected past daily digest */}
										{current && !isWeeklyDigestKey(current.digest_date, meta?.edition_type) && genWindowHours !== 168 && (
											<label className="flex cursor-pointer items-center gap-2 rounded-lg bg-stone-50 px-2.5 py-2 text-[11px] text-stone-600 dark:bg-stone-800/60 dark:text-stone-300">
												<input
													type="checkbox"
													checked={overwriteCurrentDate}
													onChange={(e) => setOverwriteCurrentDate(e.target.checked)}
													className="h-3.5 w-3.5 rounded accent-orange-500"
												/>
												<span>重生成当前查看日期 ({current.digest_date})</span>
											</label>
										)}

										<div className="flex items-center justify-between gap-2 pt-1">
											<button
												type="button"
												onClick={() => {
													setGenWindowHours(24);
													setGenScope("all");
													setGenFocusTopic("");
													setGenMinScore(defaultMinScore >= 3 && defaultMinScore <= 5 ? defaultMinScore : 4);
													setOverwriteCurrentDate(false);
												}}
												className="text-[11px] font-medium text-stone-400 hover:text-stone-700 dark:hover:text-stone-200"
											>
												重置默认
											</button>
											<button
												type="button"
												onClick={handleSubmitCustomGenerate}
												disabled={isGenerating}
												className="flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97] disabled:opacity-50"
											>
												<Sparkles className="h-3.5 w-3.5" />
												<span>{genWindowHours === 168 ? "生成本周周报" : "按配置生成"}</span>
											</button>
										</div>
									</div>
								</div>
							)}
						</div>

						{/* Primary Quick Generate Button */}
						<button
							type="button"
							onClick={() => onGenerate(buildGenerateOptions())}
							disabled={isGenerating}
							className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97] disabled:opacity-50"
						>
							{isGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
							<span>{isGenerating ? "生成中…" : current ? "重新生成" : "生成今日简报"}</span>
						</button>
					</div>
				</div>
			</header>

			{/* Mobile Horizontal Date Switcher */}
			{digests.length > 0 && (
				<div className="no-scrollbar flex shrink-0 items-center gap-2 overflow-x-auto border-b border-stone-200/70 bg-stone-50/80 px-3 py-2.5 sm:hidden dark:border-stone-800/80 dark:bg-stone-900/30">
					{digests.map((d) => {
						const active = current?.digest_date === d.digest_date;
						const weekly = isWeeklyDigestKey(d.digest_date, d.meta?.edition_type);
						const itemUnread = active && unreadCount !== undefined ? unreadCount : d.unread_count;
						return (
							<button
								key={d.id}
								type="button"
								onClick={() => handleSelectDate(d.digest_date)}
								className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium tabular-nums transition active:scale-[0.97] ${
									active
										? "bg-orange-500 text-white shadow-2xs"
										: "border border-stone-200/80 bg-white text-stone-600 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300"
								}`}
							>
								{typeof itemUnread === "number" && itemUnread > 0 && (
									<span
										className={`h-1.5 w-1.5 rounded-full ${active ? "bg-white" : "bg-orange-500"}`}
										aria-hidden="true"
									/>
								)}
								<span>{d.digest_date}</span>
								{weekly && (
									<span className={`text-[10px] ${active ? "text-orange-100" : "text-violet-600 dark:text-violet-400"}`}>
										周报
									</span>
								)}
							</button>
						);
					})}
				</div>
			)}

			<div className="flex flex-1 overflow-hidden">
				{/* Rich Archive Sidebar */}
				<aside className="hidden w-64 shrink-0 flex-col border-r border-stone-200/80 bg-stone-50/90 sm:flex lg:w-72 dark:border-stone-800/80 dark:bg-stone-900/30">
					{digests.length > 0 && (
						<div className="shrink-0 border-b border-stone-200/70 p-2.5 dark:border-stone-800/70">
							<div className="relative">
								<Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-stone-400" />
								<input
									type="text"
									value={archiveSearch}
									onChange={(e) => setArchiveSearch(e.target.value)}
									placeholder="筛选归档日期、标题或标签…"
									aria-label="筛选历史简报"
									className="h-8 w-full rounded-lg border border-stone-200/80 bg-white pr-7 pl-8 text-xs text-stone-800 placeholder-stone-400 outline-none transition focus:border-orange-400 dark:border-stone-800 dark:bg-stone-900/90 dark:text-stone-200 dark:placeholder-stone-500 dark:focus:border-orange-500"
								/>
								{archiveSearch && (
									<button
										type="button"
										onClick={() => setArchiveSearch("")}
										aria-label="清空归档搜索"
										className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-stone-400 hover:text-stone-700 dark:hover:text-stone-200"
									>
										<X className="h-3 w-3" />
									</button>
								)}
							</div>
						</div>
					)}

					<div className="flex-1 overflow-y-auto p-2.5">
						{isLoading ? (
							<div className="space-y-2">
								{Array.from({ length: 4 }).map((_, i) => (
									<div
										key={i}
										className="animate-pulse space-y-2 rounded-xl border border-stone-200/60 bg-white/80 p-3 dark:border-stone-800/60 dark:bg-stone-900/40"
									>
										<div className="h-3.5 w-2/3 rounded bg-stone-200/90 dark:bg-stone-800" />
										<div className="h-3 w-full rounded bg-stone-100 dark:bg-stone-800/60" />
										<div className="flex gap-1">
											<div className="h-4 w-12 rounded-full bg-stone-100 dark:bg-stone-800/60" />
											<div className="h-4 w-10 rounded-full bg-stone-100 dark:bg-stone-800/60" />
										</div>
									</div>
								))}
							</div>
						) : digests.length === 0 ? (
							<p className="px-3 py-4 text-xs leading-relaxed text-stone-400">
								还没有生成过简报，点击右上角立即生成。
							</p>
						) : filteredDigests.length === 0 ? (
							<div className="px-3 py-6 text-center text-xs text-stone-400">
								未找到匹配的归档简报
							</div>
						) : (
							<div className="space-y-2">
								{filteredDigests.map((d) => {
									const active = current?.digest_date === d.digest_date;
									const weekly = isWeeklyDigestKey(d.digest_date, d.meta?.edition_type);
									const lead = d.meta?.lead_headline || d.title;
									const topTags = (d.meta?.top_tags ?? []).slice(0, 3);
									const itemUnread = active && unreadCount !== undefined ? unreadCount : d.unread_count;
									const allRead = typeof itemUnread === "number" && itemUnread === 0 && d.article_count > 0;

									return (
										<button
											key={d.id}
											type="button"
											onClick={() => handleSelectDate(d.digest_date)}
											className={`block w-full rounded-xl border px-3 py-2.5 text-left transition-colors active:scale-[0.99] ${
												active
													? "border-orange-300/90 bg-orange-50/90 shadow-2xs dark:border-orange-500/40 dark:bg-orange-950/35"
													: "border-stone-200/65 bg-white/90 hover:border-stone-300/80 hover:bg-white dark:border-stone-800/70 dark:bg-stone-900/50 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/90"
											}`}
										>
											<div className="flex items-center justify-between gap-1.5">
												<div className="flex min-w-0 items-center gap-1.5">
													{typeof itemUnread === "number" && itemUnread > 0 ? (
														<span
															className="h-2 w-2 shrink-0 rounded-full bg-orange-500"
															title={`剩余 ${itemUnread} 篇未读`}
														/>
													) : allRead ? (
														<CheckCircle2
															className="h-3 w-3 shrink-0 text-emerald-500"
															aria-label="已全部读完"
														/>
													) : null}
													<span
														className={`truncate text-[12.5px] font-semibold tabular-nums ${
															active
																? "text-orange-700 dark:text-orange-300"
																: "text-stone-800 dark:text-stone-200"
														}`}
													>
														{d.digest_date}
													</span>
													{weekly && (
														<span className="shrink-0 rounded bg-violet-100 px-1 py-0.5 text-[9px] font-semibold text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">
															周报
														</span>
													)}
												</div>

												<span className="shrink-0 rounded-full bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-500 tabular-nums dark:bg-stone-800 dark:text-stone-400">
													{typeof itemUnread === "number" && itemUnread > 0
														? `${itemUnread}/${d.article_count}`
														: `${d.article_count} 篇`}
												</span>
											</div>

											{lead && lead !== d.digest_date && (
												<div
													className={`mt-1 line-clamp-2 text-[11.5px] leading-snug ${
														active
															? "font-medium text-stone-800 dark:text-stone-100"
															: "text-stone-600 dark:text-stone-400"
													}`}
												>
													{lead}
												</div>
											)}

											{(topTags.length > 0 || d.meta?.focus_topic) && (
												<div className="mt-2 flex flex-wrap gap-1">
													{d.meta?.focus_topic && (
														<span className="max-w-full truncate rounded-md bg-orange-100/80 px-1.5 py-0.5 text-[10px] font-medium text-orange-700 dark:bg-orange-500/20 dark:text-orange-300">
															聚焦: {d.meta.focus_topic}
														</span>
													)}
													{topTags.map((tag) => (
														<span
															key={tag}
															className="max-w-[96px] truncate rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-500 dark:bg-stone-800/90 dark:text-stone-400"
														>
															#{tag}
														</span>
													))}
												</div>
											)}
										</button>
									);
								})}
							</div>
						)}
					</div>
				</aside>

				{/* Main Editorial Reading Surface */}
				<div
					ref={contentScrollRef}
					onScroll={handleContentScroll}
					className={`safe-bottom flex-1 overflow-y-auto px-4 py-6 sm:px-8 sm:py-9 lg:px-10 ${paperSurfaceClass} ${fontFamilyClass}`}
					style={isCustomPaper ? { backgroundColor: "var(--reader-bg)", color: "var(--reader-fg)" } : undefined}
				>
					{isGenerating ? (
						<DigestGeneratingSkeleton maxWidthClass={maxWidthClass} isCustomPaper={isCustomPaper} />
					) : isLoading && !current ? (
						<div className={`mx-auto w-full ${maxWidthClass} animate-pulse space-y-5 pb-20`}>
							<div
								className={`h-8 w-3/4 rounded-lg ${isCustomPaper ? "bg-[var(--reader-border)]" : "bg-stone-200/90 dark:bg-stone-800"}`}
							/>
							<div
								className={`h-4 w-1/2 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
							/>
							<div className="space-y-2.5 pt-4">
								<div
									className={`h-3.5 w-full rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
								<div
									className={`h-3.5 w-11/12 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
								<div
									className={`h-3.5 w-4/5 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
							</div>
						</div>
					) : current ? (
						<article
							style={digestTypographyStyle}
							className={`mx-auto w-full ${maxWidthClass} ${fontFamilyClass} pb-24 transition-[max-width] duration-200`}
						>
							{/* ================================================================
							 * Morning Briefing Masthead (Headline + KPI Strip + Action Bar)
							 * ================================================================ */}
							<header
								className={`mb-7 border-b pb-6 ${isCustomPaper ? "" : "border-stone-200/80 dark:border-stone-800/80"}`}
								style={isCustomPaper ? { borderColor: "var(--reader-border)" } : undefined}
							>
								{/* Eyebrow Badges */}
								<div className="mb-3 flex flex-wrap items-center gap-2">
									<span
										className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
											isCustomPaper
												? "border"
												: "bg-orange-50 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300"
										}`}
										style={
											isCustomPaper
												? {
														backgroundColor: "var(--reader-surface)",
														borderColor: "var(--reader-border)",
														color: "var(--reader-accent)",
													}
												: undefined
										}
									>
										<Calendar className="h-3 w-3" />
										<span>{current.digest_date}</span>
									</span>

									{editionBadge && (
										<span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${editionBadge.cls}`}>
											{editionBadge.label}
										</span>
									)}

									{meta?.scope === "unread" && (
										<span
											className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
												isCustomPaper
													? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-muted)]"
													: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
											}`}
										>
											仅未读
										</span>
									)}

									{meta?.scope === "folder" && (
										<span
											className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
												isCustomPaper
													? "border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[var(--reader-muted)]"
													: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
											}`}
										>
											分组: {(meta.folder_id && folderNameById.get(meta.folder_id)) || meta.folder_id || "指定分组"}
										</span>
									)}

									{meta?.focus_topic && (
										<span
											className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
												isCustomPaper && !isLightPaper
													? "border border-orange-400/35 bg-orange-500/20 text-orange-300"
													: "bg-orange-100/80 text-orange-800 dark:bg-orange-500/20 dark:text-orange-300"
											}`}
										>
											聚焦: {meta.focus_topic}
										</span>
									)}
								</div>

								{/* Dynamic Magazine Headline */}
								<h1
									className={`text-[calc(var(--digest-font-size)*1.65)] leading-[1.28] font-bold tracking-tight sm:text-[calc(var(--digest-font-size)*1.85)] ${titleFontClass} ${
										isCustomPaper ? "" : "text-stone-900 dark:text-stone-50"
									}`}
									style={headingStyle}
								>
									{displayHeadline}
								</h1>

								{/* KPI Stats Strip */}
								<div
									className={`mt-3.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs tabular-nums ${
										isCustomPaper ? "" : "text-stone-500 dark:text-stone-400"
									}`}
									style={mutedStyle}
								>
									{meta ? (
										<>
											<span>
												扫描 <strong style={headingStyle} className={isCustomPaper ? "" : "text-stone-800 dark:text-stone-200"}>{meta.scanned_count}</strong> 篇
											</span>
											<span aria-hidden="true">·</span>
											<span>
												<strong style={headingStyle} className={isCustomPaper ? "" : "text-stone-800 dark:text-stone-200"}>{meta.feed_count}</strong> 源
											</span>
											<span aria-hidden="true">·</span>
											<span>
												精选 <strong style={headingStyle} className={isCustomPaper ? "" : "text-stone-800 dark:text-stone-200"}>{meta.curated_count || current.article_count}</strong> 篇
											</span>
										</>
									) : (
										<span className="inline-flex items-center gap-1">
											<FileText className="h-3.5 w-3.5 opacity-75" />
											收录 {current.article_count} 篇高分精选
										</span>
									)}

									{typeof unreadCount === "number" && current.article_count > 0 && (
										<>
											<span aria-hidden="true">·</span>
											{unreadCount > 0 ? (
												<span className="font-semibold text-orange-600 dark:text-orange-400">
													剩余 {unreadCount} 篇未读
												</span>
											) : (
												<span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
													<CheckCircle2 className="h-3.5 w-3.5" />
													全部已读
												</span>
											)}
										</>
									)}

									<span aria-hidden="true">·</span>
									<span>{new Date(current.created_at * 1000).toLocaleString("zh-CN")}</span>
								</div>

								{/* Action Buttons Row */}
								<div className="mt-4 flex flex-wrap items-center gap-2">
									{onMarkDigestRead && current.article_count > 0 && (
										<button
											type="button"
											onClick={() => onMarkDigestRead(current.digest_date)}
											disabled={isMarkingAllRead || unreadCount === 0}
											style={
												isCustomPaper && unreadCount !== 0
													? {
															backgroundColor: "var(--reader-surface)",
															borderColor: "var(--reader-border)",
															color: "var(--reader-fg)",
														}
													: undefined
											}
											className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition active:scale-[0.97] disabled:cursor-default disabled:opacity-55 ${
												unreadCount === 0
													? isCustomPaper
														? isLightPaper
															? "border-emerald-300 bg-emerald-50 text-emerald-800"
															: "border-emerald-500/35 bg-emerald-950/50 text-emerald-300"
														: "border-emerald-200/80 bg-emerald-50/70 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-950/30 dark:text-emerald-300"
													: isCustomPaper
														? "hover:opacity-85"
														: "border-stone-200/90 bg-white text-stone-700 hover:border-orange-300 hover:bg-orange-50/60 hover:text-orange-700 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-200 dark:hover:border-orange-500/40 dark:hover:bg-orange-950/30 dark:hover:text-orange-300"
											}`}
										>
											{isMarkingAllRead ? (
												<Loader2 className="h-3.5 w-3.5 animate-spin" />
											) : (
												<CheckCheck className="h-3.5 w-3.5" />
											)}
											<span>{unreadCount === 0 ? "本报已全部读完" : "一键全部标为已读"}</span>
										</button>
									)}

									<button
										type="button"
										onClick={handleCopyMarkdown}
										style={
											isCustomPaper && !copied
												? {
														backgroundColor: "var(--reader-surface)",
														borderColor: "var(--reader-border)",
														color: "var(--reader-fg)",
													}
												: undefined
										}
										className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] ${
											copied
												? isCustomPaper
													? isLightPaper
														? "border-emerald-300 bg-emerald-50 text-emerald-800"
														: "border-emerald-500/35 bg-emerald-950/50 text-emerald-300"
													: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/35 dark:bg-emerald-950/40 dark:text-emerald-300"
												: isCustomPaper
													? "hover:opacity-85"
													: "border-stone-200/90 bg-white/80 text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
										}`}
									>
										{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
										<span>{copied ? "已复制 Markdown" : "复制 Markdown"}</span>
									</button>

									<button
										type="button"
										onClick={handleRetryCurrentDigest}
										disabled={isGenerating}
										style={
											isCustomPaper
												? {
														backgroundColor: "var(--reader-surface)",
														borderColor: "var(--reader-border)",
														color: "var(--reader-fg)",
													}
												: undefined
										}
										className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
											isCustomPaper
												? "hover:opacity-85"
												: "border-stone-200/90 bg-white/80 text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
										}`}
									>
										<RotateCw className="h-3.5 w-3.5" />
										<span>重生成本期</span>
									</button>
								</div>
							</header>

							{/* Amber Fallback Notice Banner */}
							{meta?.used_fallback && (
								<div
									role="status"
									className={`mb-7 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3.5 ${
										isCustomPaper && !isLightPaper
											? "border-amber-500/35 bg-amber-950/35 text-amber-200"
											: "border-amber-300/80 bg-amber-50/90 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/30 dark:text-amber-200"
									}`}
								>
									<div className="flex min-w-0 flex-1 items-start gap-2.5">
										<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
										<div className="min-w-0 text-xs leading-relaxed">
											<div className="font-semibold">本期简报已降级为结构化保底汇总</div>
											<p className="mt-0.5 opacity-85">
												AI 编排模型本次未能正常返回，系统已基于文章评分与主题自动组装结构化简报。你可以一键重试 AI 深度编排。
											</p>
										</div>
									</div>
									<button
										type="button"
										onClick={handleRetryCurrentDigest}
										disabled={isGenerating}
										className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-semibold text-white shadow-2xs transition hover:bg-amber-700 active:scale-[0.97] disabled:opacity-50"
									>
										<RotateCw className="h-3.5 w-3.5" />
										<span>重试 AI 生成</span>
									</button>
								</div>
							)}

							{/* ================================================================
							 * Structured Magazine Body (when content_json exists)
							 * ================================================================ */}
							{contentJson ? (
								<div onClick={handleMarkdownClick} className={`digest-inline-prose ${fontFamilyClass} space-y-9`}>
									{/* 1. 今日概览 (Overview Editorial Callout Card) */}
									{contentJson.overview.length > 0 && (
										<section
											aria-label="今日概览"
											className={`rounded-2xl border border-l-4 p-5 ${
												isCustomPaper
													? ""
													: "border-orange-200/75 border-l-orange-500 bg-orange-50/45 dark:border-orange-500/20 dark:border-l-orange-500 dark:bg-orange-950/20"
											}`}
											style={
												isCustomPaper
													? {
															backgroundColor: "var(--reader-surface)",
															borderColor: "var(--reader-border)",
															borderLeftColor: "var(--reader-accent)",
														}
													: undefined
											}
										>
											<div className="mb-3 flex items-center gap-2">
												<Sparkles
													className={`h-4 w-4 ${isCustomPaper ? "" : "text-orange-500"}`}
													style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
												/>
												<h2
													className="text-xs font-bold tracking-wider uppercase"
													style={headingStyle}
												>
													今日概览
												</h2>
											</div>
											<ul className="space-y-3">
												{contentJson.overview.map((item, idx) => (
													<li key={idx} className="flex items-start gap-2.5">
														<span
															className={`mt-2 h-1.5 w-1.5 shrink-0 rounded-full ${
																isCustomPaper ? "bg-[var(--reader-accent)]" : "bg-orange-500"
															}`}
															aria-hidden="true"
														/>
														<div className="min-w-0 flex-1">
															{renderOverviewText(item.text, item.article_refs, item.article_ids)}
														</div>
													</li>
												))}
											</ul>
										</section>
									)}

									{/* 2. 今日必读 (Must Reads Feature Cards) */}
									{contentJson.must_reads.length > 0 && (
										<section aria-label="今日必读" className="space-y-4">
											<div className="flex items-center justify-between gap-2">
												<div className="flex items-center gap-2">
													<Flame className="h-4.5 w-4.5 text-orange-500" />
													<h2
														className={`text-base font-bold tracking-tight ${titleFontClass} ${
															isCustomPaper ? "" : "text-stone-900 dark:text-stone-100"
														}`}
														style={headingStyle}
													>
														今日必读
													</h2>
													<span
														className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
															isCustomPaper
																? "bg-[var(--reader-surface)] text-[var(--reader-muted)]"
																: "bg-orange-100/80 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
														}`}
													>
														{contentJson.must_reads.length} 篇
													</span>
												</div>
											</div>

											<div className="space-y-4">
												{contentJson.must_reads.map((mr, idx) => {
													const resolved = resolveRef(mr.article_ref, mr.article_id);
													const article = resolved?.article ?? null;
													const articleId = resolved?.id ?? null;
													const isRead = article?.is_read ?? false;
													const isStarred = article?.is_starred ?? false;
													const title = article
														? article.title_zh || article.title
														: `精选必读 ${mr.article_ref || `#${idx + 1}`}`;
													const contentTypeLabel = article?.ai_content_type
														? CONTENT_TYPE_LABELS[article.ai_content_type]
														: null;

													return (
														<div
															key={articleId || `${mr.article_ref}-${idx}`}
															style={cardSurfaceStyle}
															className={`group rounded-2xl border p-5 transition-all ${
																isCustomPaper
																	? isRead
																		? "opacity-85"
																		: ""
																	: isRead
																		? "border-stone-200/70 bg-stone-50/55 dark:border-stone-800/70 dark:bg-stone-900/35"
																		: "border-stone-200/90 bg-white shadow-2xs hover:border-orange-300/80 dark:border-stone-800 dark:bg-stone-900/65 dark:hover:border-orange-500/40"
															}`}
														>
															{/* Top Meta Row */}
															<div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
																<div className="flex min-w-0 items-center gap-2 text-xs">
																	<span
																		className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-bold tabular-nums ${
																			isCustomPaper
																				? "bg-[var(--reader-code-bg)] text-[var(--reader-accent)]"
																				: "bg-orange-500/12 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
																		}`}
																	>
																		{idx + 1}
																	</span>
																	{article && (
																		<ArticleFavicon url={article.feed_icon_url} title={article.feed_title} />
																	)}
																	<span
																		className={`truncate font-medium ${
																			isCustomPaper ? "" : "text-stone-600 dark:text-stone-300"
																		}`}
																		style={mutedStyle}
																	>
																		{article?.feed_title || mr.article_ref}
																	</span>
																	{contentTypeLabel && (
																		<span
																			className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
																				isCustomPaper
																					? "bg-[var(--reader-code-bg)] text-[var(--reader-muted)]"
																					: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-400"
																			}`}
																		>
																			{contentTypeLabel}
																		</span>
																	)}
																	{article?.published_at ? (
																		<span
																			className={`hidden shrink-0 text-[11px] tabular-nums sm:inline ${
																				isCustomPaper ? "" : "text-stone-400 dark:text-stone-500"
																			}`}
																			style={mutedStyle}
																		>
																			· {formatRelativeTime(article.published_at)}
																		</span>
																	) : null}
																</div>

																<div className="flex shrink-0 items-center gap-1.5">
																	{article?.is_boosted && (
																		<span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
																			加权
																		</span>
																	)}
																	{article?.ai_score !== null && article?.ai_score !== undefined && (
																		<span
																			className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${getScoreTierClasses(
																				article.ai_score,
																				isCustomPaper,
																				isLightPaper,
																			)}`}
																		>
																			<span>{article.ai_score}★</span>
																			{article.ai_score >= 5 && <span>必读</span>}
																			{typeof article.ai_score_100 === "number" && (
																				<span className="opacity-75">· {article.ai_score_100}</span>
																			)}
																		</span>
																	)}
																	{isRead ? (
																		<span className="inline-flex items-center gap-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
																			<CheckCircle2 className="h-3.5 w-3.5" />
																		</span>
																	) : (
																		<span
																			className="h-2 w-2 rounded-full bg-orange-500"
																			title="未读"
																		/>
																	)}
																</div>
															</div>

															{/* Title */}
															<h3
																className={`text-[calc(var(--digest-font-size)*1.16)] leading-[1.35] font-bold tracking-tight sm:text-[calc(var(--digest-font-size)*1.22)] ${titleFontClass}`}
															>
																{articleId && canOpenArticle ? (
																	<button
																		type="button"
																		onClick={() =>
																			openArticle(articleId, {
																				digestId: current.id,
																				digestDate: current.digest_date,
																				whyItMatters: mr.why_it_matters || undefined,
																				readingAngle: mr.reading_angle || undefined,
																			})
																		}
																		style={headingStyle}
																		className={`text-left transition ${
																			isCustomPaper
																				? "hover:opacity-80"
																				: isRead
																					? "text-stone-600 hover:text-orange-600 dark:text-stone-300 dark:hover:text-orange-400"
																					: "text-stone-900 hover:text-orange-600 dark:text-stone-50 dark:hover:text-orange-400"
																		}`}
																	>
																		{title}
																	</button>
																) : (
																	<span style={headingStyle}>{title}</span>
																)}
															</h3>

															{/* Why It Matters */}
															{mr.why_it_matters && (
																<p
																	className={`mt-2.5 text-[var(--digest-font-size)] leading-[var(--digest-line-height)] ${
																		isCustomPaper ? "" : "text-stone-700 dark:text-stone-300"
																	}`}
																	dangerouslySetInnerHTML={{ __html: renderInline(mr.why_it_matters) }}
																/>
															)}

															{/* Key Takeaways */}
															{mr.key_takeaways.length > 0 && (
																<ul
																	className={`mt-3 space-y-1.5 border-t pt-3 text-[calc(var(--digest-font-size)*0.94)] leading-[var(--digest-line-height)] ${
																		isCustomPaper
																			? "border-[var(--reader-border)]"
																			: "border-stone-200/70 text-stone-700 dark:border-stone-800/80 dark:text-stone-300"
																	}`}
																>
																	{mr.key_takeaways.map((point, ptIdx) => (
																		<li key={ptIdx} className="flex items-start gap-2">
																			<span className="mt-0.5 shrink-0 font-bold text-orange-500">•</span>
																			<span
																				className="min-w-0 flex-1"
																				dangerouslySetInnerHTML={{ __html: renderInline(point) }}
																			/>
																		</li>
																	))}
																</ul>
															)}

															{/* Optional Reading Angle */}
															{mr.reading_angle && (
																<div
																	className={`mt-3 rounded-xl px-3 py-2 text-[calc(var(--digest-font-size)*0.88)] leading-[var(--digest-line-height)] ${
																		isCustomPaper
																			? "bg-[var(--reader-code-bg)] text-[var(--reader-muted)]"
																			: "bg-stone-100/85 text-stone-600 dark:bg-stone-800/70 dark:text-stone-300"
																	}`}
																>
																	<span className="font-semibold text-orange-600 dark:text-orange-400">阅读视角：</span>
																	<span
																		dangerouslySetInnerHTML={{ __html: renderInline(mr.reading_angle) }}
																	/>
																</div>
															)}

															{/* Inline Action Bar */}
															<div
																className={`mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-3 ${
																	isCustomPaper
																		? "border-[var(--reader-border)]"
																		: "border-stone-100 dark:border-stone-800/70"
																}`}
															>
																<div className="flex flex-wrap items-center gap-1.5">
																	{articleId && canOpenArticle && (
																		<button
																			type="button"
																			onClick={() =>
																				openArticle(articleId, {
																					digestId: current.id,
																					digestDate: current.digest_date,
																					whyItMatters: mr.why_it_matters || undefined,
																					readingAngle: mr.reading_angle || undefined,
																				})
																			}
																			className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-orange-500 px-2.5 text-xs font-semibold text-white shadow-2xs transition hover:bg-orange-600 active:scale-[0.97]"
																		>
																			<BookOpen className="h-3.5 w-3.5" />
																			<span>站内阅读</span>
																		</button>
																	)}

																	{article && onToggleArticleStar && (
																		<button
																			type="button"
																			onClick={() => onToggleArticleStar(article)}
																			className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] ${
																				isStarred
																					? "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-300"
																					: isCustomPaper
																						? "border-[var(--reader-border)] bg-[var(--reader-bg)] text-[var(--reader-fg)] hover:opacity-85"
																						: "border-stone-200/90 bg-white text-stone-600 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800"
																			}`}
																		>
																			<Star className={`h-3.5 w-3.5 ${isStarred ? "fill-amber-400 text-amber-500" : ""}`} />
																			<span>{isStarred ? "已星标" : "星标"}</span>
																		</button>
																	)}

																	{article && onToggleArticleRead && (
																		<button
																			type="button"
																			onClick={() => onToggleArticleRead(article)}
																			className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] ${
																				isRead
																					? isCustomPaper
																						? "border-[var(--reader-border)] bg-[var(--reader-bg)] text-[var(--reader-muted)]"
																						: "border-emerald-200/80 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100/70 dark:border-emerald-500/30 dark:bg-emerald-950/30 dark:text-emerald-300"
																					: isCustomPaper
																						? "border-[var(--reader-border)] bg-[var(--reader-bg)] text-[var(--reader-fg)] hover:opacity-85"
																						: "border-stone-200/90 bg-white text-stone-600 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800"
																			}`}
																		>
																			{isRead ? (
																				<CheckCircle2 className="h-3.5 w-3.5" />
																			) : (
																				<Circle className="h-3.5 w-3.5" />
																			)}
																			<span>{isRead ? "已读" : "标为已读"}</span>
																		</button>
																	)}
																</div>

																{article?.url && (
																	<a
																		href={article.url}
																		target="_blank"
																		rel="noopener noreferrer"
																		className={`inline-flex items-center gap-1 text-[11px] font-medium transition ${
																			isCustomPaper
																				? "text-[var(--reader-muted)] hover:text-[var(--reader-accent)]"
																				: "text-stone-400 hover:text-orange-600 dark:text-stone-500 dark:hover:text-orange-400"
																		}`}
																	>
																		<span>原文链接</span>
																		<ExternalLink className="h-3 w-3" />
																	</a>
																)}
															</div>
														</div>
													);
												})}
											</div>
										</section>
									)}

									{/* 3. 主题脉络 (Thematic Clusters with Jumpable TOC Pills) */}
									{contentJson.clusters.length > 0 && (
										<section aria-label="主题脉络" className="space-y-4">
											<div className="flex items-center gap-2">
												<Layers className="h-4.5 w-4.5 text-orange-500" />
												<h2
													className={`text-base font-bold tracking-tight ${titleFontClass} ${
														isCustomPaper ? "" : "text-stone-900 dark:text-stone-100"
													}`}
													style={headingStyle}
												>
													主题脉络
												</h2>
												<span
													className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
														isCustomPaper
															? "bg-[var(--reader-surface)] text-[var(--reader-muted)]"
															: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
													}`}
												>
													{contentJson.clusters.length} 个主题
												</span>
											</div>

											{/* Jumpable Horizontal TOC Topic Pills */}
											{contentJson.clusters.length > 1 && (
												<nav
													aria-label="主题快速跳转"
													className="no-scrollbar flex items-center gap-2 overflow-x-auto pb-1"
												>
													{contentJson.clusters.map((cluster, idx) => (
														<button
															key={`${cluster.theme}-${idx}`}
															type="button"
															onClick={() => handleJumpToCluster(idx)}
															style={
																isCustomPaper
																	? {
																			backgroundColor: "var(--reader-surface)",
																			borderColor: "var(--reader-border)",
																			color: "var(--reader-fg)",
																		}
																	: undefined
															}
															className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition active:scale-[0.97] ${
																isCustomPaper
																	? "hover:opacity-85"
																	: "border-stone-200/90 bg-stone-50/90 text-stone-700 hover:border-orange-300 hover:bg-orange-50/70 hover:text-orange-700 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-orange-500/40 dark:hover:bg-orange-950/30 dark:hover:text-orange-300"
															}`}
														>
															<span>{cluster.theme}</span>
															<span className="text-[10px] opacity-65 tabular-nums">
																{cluster.items.length}
															</span>
														</button>
													))}
												</nav>
											)}

											{/* Grouped Theme Cards */}
											<div className="space-y-4">
												{contentJson.clusters.map((cluster, clusterIdx) => {
													const isCollapsed = Boolean(collapsedClusters[clusterIdx]);
													return (
														<div
															key={`${cluster.theme}-${clusterIdx}`}
															id={`digest-cluster-${clusterIdx}`}
															style={cardSurfaceStyle}
															className={`scroll-mt-6 overflow-hidden rounded-2xl border ${
																isCustomPaper
																	? ""
																	: "border-stone-200/80 bg-white dark:border-stone-800/80 dark:bg-stone-900/50"
															}`}
														>
															<button
																type="button"
																onClick={() =>
																	updateCollapsedClusters((prev) => ({
																		...prev,
																		[clusterIdx]: !prev[clusterIdx],
																	}))
																}
																aria-expanded={!isCollapsed}
																className={`flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition ${
																	isCustomPaper
																		? "hover:opacity-90"
																		: "bg-stone-50/70 hover:bg-stone-100/70 dark:bg-stone-900/80 dark:hover:bg-stone-800/60"
																}`}
															>
																<div className="flex min-w-0 items-center gap-2">
																	<span className="h-2 w-2 shrink-0 rounded-full bg-orange-500" aria-hidden="true" />
																	<h3
																		className={`truncate text-[calc(var(--digest-font-size)*1.05)] font-bold tracking-tight ${titleFontClass} ${
																			isCustomPaper ? "" : "text-stone-900 dark:text-stone-100"
																		}`}
																		style={headingStyle}
																	>
																		{cluster.theme}
																	</h3>
																	<span
																		className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
																			isCustomPaper
																				? "bg-[var(--reader-code-bg)] text-[var(--reader-muted)]"
																				: "bg-stone-200/75 text-stone-600 dark:bg-stone-800 dark:text-stone-400"
																		}`}
																	>
																		{cluster.items.length} 条
																	</span>
																</div>
																<ChevronDown
																	className={`h-4 w-4 shrink-0 transition-transform duration-150 ${
																		isCollapsed ? "-rotate-90" : ""
																	} ${isCustomPaper ? "text-[var(--reader-muted)]" : "text-stone-400"}`}
																/>
															</button>

															{!isCollapsed && (
																<div
																	className={`border-t px-5 py-4 ${
																		isCustomPaper
																			? "border-[var(--reader-border)]"
																			: "border-stone-200/70 dark:border-stone-800/70"
																	}`}
																>
																	{cluster.summary && (
																		<p
																			className={`mb-4 text-[calc(var(--digest-font-size)*0.96)] leading-[var(--digest-line-height)] ${
																				isCustomPaper ? "" : "text-stone-600 dark:text-stone-300"
																			}`}
																			style={mutedStyle}
																			dangerouslySetInnerHTML={{ __html: renderInline(cluster.summary) }}
																		/>
																	)}

																	<div
																		className={`divide-y ${
																			isCustomPaper
																				? "divide-[var(--reader-border)]"
																				: "divide-stone-100 dark:divide-stone-800/70"
																		}`}
																	>
																		{cluster.items.map((item, itemIdx) => {
																			const sources = resolveRefList(item.article_refs, item.article_ids);
																			const primary = sources[0] ?? null;
																			const isMultiSource = sources.length > 1;
																			const primaryArticle = primary?.article ?? null;

																			return (
																				<div key={itemIdx} className="py-3 first:pt-0 last:pb-0">
																					{isMultiSource ? (
																						/* Multi-source merged story */
																						<div className="space-y-2">
																							<div className="flex items-start gap-2">
																								<span className="mt-1 shrink-0 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300">
																									{sources.length} 源综合
																								</span>
																								<p
																									className="min-w-0 flex-1 text-[calc(var(--digest-font-size)*0.95)] leading-[var(--digest-line-height)]"
																									dangerouslySetInnerHTML={{
																										__html: renderInline(item.one_liner),
																									}}
																								/>
																							</div>

																							<div className="flex flex-wrap gap-1.5 pl-0 sm:pl-1">
																								{sources.map((src) => {
																									const art = src.article;
																									const artTitle = art
																										? art.title_zh || art.title
																										: src.refLabel;
																									return (
																										<div
																											key={src.id}
																											className={`inline-flex max-w-full items-center gap-1 rounded-lg border p-1 pr-1.5 text-xs transition ${
																												isCustomPaper
																													? "border-[var(--reader-border)] bg-[var(--reader-bg)]"
																													: art?.is_read
																														? "border-stone-200/70 bg-stone-50/80 text-stone-500 dark:border-stone-800 dark:bg-stone-900/50 dark:text-stone-400"
																														: "border-stone-200/90 bg-white text-stone-700 hover:border-orange-300 dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-200 dark:hover:border-orange-500/40"
																											}`}
																										>
																											<button
																												type="button"
																												onClick={() => openArticle(src.id)}
																												title={artTitle}
																												className="flex min-w-0 items-center gap-1.5 px-1 text-left"
																											>
																												{art && (
																													<ArticleFavicon
																														url={art.feed_icon_url}
																														title={art.feed_title}
																													/>
																												)}
																												<span className="max-w-[180px] truncate font-medium">
																													{art?.feed_title || src.refLabel}
																												</span>
																												{art?.ai_score !== null && art?.ai_score !== undefined && (
																													<span
																														className={`rounded px-1 py-0.5 text-[10px] font-semibold tabular-nums ${getScoreTierClasses(
																															art.ai_score,
																															isCustomPaper,
																															isLightPaper,
																														)}`}
																													>
																														{art.ai_score}★
																													</span>
																												)}
																											</button>
																											{art && onToggleArticleStar && (
																												<button
																													type="button"
																													onClick={() => onToggleArticleStar(art)}
																													aria-label={art.is_starred ? "取消星标" : "加入星标"}
																													className="flex h-5 w-5 items-center justify-center rounded hover:bg-stone-100 dark:hover:bg-stone-800"
																												>
																													<Star
																														className={`h-3 w-3 ${
																															art.is_starred
																																? "fill-amber-400 text-amber-500"
																																: "text-stone-400"
																														}`}
																													/>
																												</button>
																											)}
																											{art && onToggleArticleRead && (
																												<button
																													type="button"
																													onClick={() => onToggleArticleRead(art)}
																													aria-label={art.is_read ? "标为未读" : "标为已读"}
																													className="flex h-5 w-5 items-center justify-center rounded hover:bg-stone-100 dark:hover:bg-stone-800"
																												>
																													{art.is_read ? (
																														<CheckCircle2 className="h-3 w-3 text-emerald-500" />
																													) : (
																														<Circle className="h-3 w-3 text-stone-400" />
																													)}
																												</button>
																											)}
																										</div>
																									);
																								})}
																							</div>
																						</div>
																					) : (
																						/* Single-source cluster story */
																						<div className="flex items-start justify-between gap-3">
																							<div className="min-w-0 flex-1 space-y-1">
																								{primary && (
																									<div className="flex flex-wrap items-center gap-1.5 text-xs">
																										{primaryArticle && (
																											<ArticleFavicon
																												url={primaryArticle.feed_icon_url}
																												title={primaryArticle.feed_title}
																											/>
																										)}
																										<button
																											type="button"
																											onClick={() => openArticle(primary.id)}
																											style={headingStyle}
																											className={`text-left text-[calc(var(--digest-font-size)*0.96)] font-semibold transition ${
																												isCustomPaper
																													? "hover:opacity-80"
																													: primaryArticle?.is_read
																														? "text-stone-500 hover:text-orange-600 dark:text-stone-400 dark:hover:text-orange-400"
																														: "text-stone-900 hover:text-orange-600 dark:text-stone-100 dark:hover:text-orange-400"
																											}`}
																										>
																											{primaryArticle
																												? primaryArticle.title_zh || primaryArticle.title
																												: primary.refLabel}
																										</button>
																										{primaryArticle?.feed_title && (
																											<span
																												className={`text-[11px] ${
																													isCustomPaper ? "" : "text-stone-400 dark:text-stone-500"
																												}`}
																												style={mutedStyle}
																											>
																												· {primaryArticle.feed_title}
																											</span>
																										)}
																										{primaryArticle?.ai_score !== null &&
																											primaryArticle?.ai_score !== undefined && (
																												<span
																													className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${getScoreTierClasses(
																														primaryArticle.ai_score,
																														isCustomPaper,
																														isLightPaper,
																													)}`}
																												>
																													{primaryArticle.ai_score}★
																												</span>
																											)}
																									</div>
																								)}
																								<p
																									className={`text-[calc(var(--digest-font-size)*0.94)] leading-[var(--digest-line-height)] ${
																										isCustomPaper
																											? "text-[var(--reader-fg)] opacity-90"
																											: "text-stone-600 dark:text-stone-300"
																									}`}
																									dangerouslySetInnerHTML={{
																										__html: renderInline(item.one_liner),
																									}}
																								/>
																							</div>

																							{primaryArticle && (
																								<div className="flex shrink-0 items-center gap-0.5 pt-0.5">
																									{onToggleArticleStar && (
																										<button
																											type="button"
																											onClick={() => onToggleArticleStar(primaryArticle)}
																											aria-label={primaryArticle.is_starred ? "取消星标" : "星标"}
																											title={primaryArticle.is_starred ? "取消星标" : "加入星标"}
																											className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-amber-500 dark:hover:bg-stone-800"
																										>
																											<Star
																												className={`h-3.5 w-3.5 ${
																													primaryArticle.is_starred
																														? "fill-amber-400 text-amber-500"
																														: ""
																												}`}
																											/>
																										</button>
																									)}
																									{onToggleArticleRead && (
																										<button
																											type="button"
																											onClick={() => onToggleArticleRead(primaryArticle)}
																											aria-label={primaryArticle.is_read ? "标为未读" : "标为已读"}
																											title={primaryArticle.is_read ? "标为未读" : "标为已读"}
																											className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-emerald-600 dark:hover:bg-stone-800"
																										>
																											{primaryArticle.is_read ? (
																												<CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
																											) : (
																												<Circle className="h-3.5 w-3.5" />
																											)}
																										</button>
																									)}
																								</div>
																							)}
																						</div>
																					)}
																				</div>
																			);
																		})}
																	</div>
																</div>
															)}
														</div>
													);
												})}
											</div>
										</section>
									)}

									{/* 4. 速览清单 (Quick Hits Compact Scannable Rows) */}
									{contentJson.quick_hits.length > 0 && (
										<section aria-label="速览清单" className="space-y-3">
											<div className="flex items-center gap-2">
												<Zap className="h-4.5 w-4.5 text-orange-500" />
												<h2
													className={`text-base font-bold tracking-tight ${titleFontClass} ${
														isCustomPaper ? "" : "text-stone-900 dark:text-stone-100"
													}`}
													style={headingStyle}
												>
													速览清单
												</h2>
												<span
													className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
														isCustomPaper
															? "bg-[var(--reader-surface)] text-[var(--reader-muted)]"
															: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
													}`}
												>
													{contentJson.quick_hits.length} 条
												</span>
											</div>

											<div
												style={cardSurfaceStyle}
												className={`divide-y overflow-hidden rounded-2xl border ${
													isCustomPaper
														? "divide-[var(--reader-border)]"
														: "divide-stone-100 border-stone-200/80 bg-white dark:divide-stone-800/75 dark:border-stone-800/80 dark:bg-stone-900/45"
												}`}
											>
												{contentJson.quick_hits.map((qh, idx) => {
													const resolved = resolveRef(qh.article_ref, qh.article_id);
													const article = resolved?.article ?? null;
													const articleId = resolved?.id ?? null;
													const isRead = article?.is_read ?? false;
													const isStarred = article?.is_starred ?? false;

													return (
														<div
															key={articleId || `${qh.article_ref}-${idx}`}
															className={`flex items-start justify-between gap-3 px-4 py-3 transition-colors ${
																isCustomPaper
																	? ""
																	: "hover:bg-stone-50/80 dark:hover:bg-stone-800/35"
															}`}
														>
															<div className="min-w-0 flex-1 space-y-1">
																<div className="flex flex-wrap items-center gap-1.5">
																	{qh.tag && (
																		<span
																			className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold ${
																				isCustomPaper
																					? "bg-[var(--reader-code-bg)] text-[var(--reader-accent)]"
																					: "bg-orange-50 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300"
																			}`}
																		>
																			{qh.tag}
																		</span>
																	)}
																	{article && (
																		<span className="inline-flex items-center gap-1 text-[11px] text-stone-500 dark:text-stone-400">
																			<ArticleFavicon url={article.feed_icon_url} title={article.feed_title} />
																			<span className="max-w-[140px] truncate">{article.feed_title}</span>
																		</span>
																	)}
																	{article?.ai_score !== null && article?.ai_score !== undefined && (
																		<span
																			className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${getScoreTierClasses(
																				article.ai_score,
																				isCustomPaper,
																				isLightPaper,
																			)}`}
																		>
																			{article.ai_score}★
																		</span>
																	)}
																	{!isRead && article && (
																		<span className="h-1.5 w-1.5 rounded-full bg-orange-500" aria-hidden="true" />
																	)}
																</div>

																<div className="text-[calc(var(--digest-font-size)*0.95)] leading-[var(--digest-line-height)]">
																	{articleId && canOpenArticle ? (
																		<button
																			type="button"
																			onClick={() => openArticle(articleId)}
																			className={`text-left transition ${
																				isCustomPaper
																					? "hover:opacity-80"
																					: isRead
																						? "text-stone-500 hover:text-orange-600 dark:text-stone-400 dark:hover:text-orange-400"
																						: "text-stone-800 hover:text-orange-600 dark:text-stone-200 dark:hover:text-orange-400"
																			}`}
																			dangerouslySetInnerHTML={{ __html: renderInline(qh.one_liner) }}
																		/>
																	) : (
																		<span dangerouslySetInnerHTML={{ __html: renderInline(qh.one_liner) }} />
																	)}
																</div>
															</div>

															<div className="flex shrink-0 items-center gap-0.5 pt-0.5">
																{article && onToggleArticleStar && (
																	<button
																		type="button"
																		onClick={() => onToggleArticleStar(article)}
																		aria-label={isStarred ? "取消星标" : "星标"}
																		title={isStarred ? "取消星标" : "加入星标"}
																		className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-amber-500 dark:hover:bg-stone-800"
																	>
																		<Star
																			className={`h-3.5 w-3.5 ${isStarred ? "fill-amber-400 text-amber-500" : ""}`}
																		/>
																	</button>
																)}
																{article && onToggleArticleRead && (
																	<button
																		type="button"
																		onClick={() => onToggleArticleRead(article)}
																		aria-label={isRead ? "标为未读" : "标为已读"}
																		title={isRead ? "标为未读" : "标为已读"}
																		className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-emerald-600 dark:hover:bg-stone-800"
																	>
																		{isRead ? (
																			<CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
																		) : (
																			<Circle className="h-3.5 w-3.5" />
																		)}
																	</button>
																)}
																{articleId && canOpenArticle && (
																	<button
																		type="button"
																		onClick={() => openArticle(articleId)}
																		aria-label="站内阅读"
																		title="站内阅读"
																		className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-orange-50 hover:text-orange-600 dark:hover:bg-orange-950/40 dark:hover:text-orange-400"
																	>
																		<BookOpen className="h-3.5 w-3.5" />
																	</button>
																)}
															</div>
														</div>
													);
												})}
											</div>
										</section>
									)}
								</div>
							) : (
								/* ================================================================
								 * Legacy Markdown Fallback Body (leading H1 stripped + internal link delegation)
								 * ================================================================ */
								<div
									onClick={handleMarkdownClick}
									className={proseClasses}
									dangerouslySetInnerHTML={{ __html: renderedFallbackHtml }}
								/>
							)}

							{/* ================================================================
							 * Hydrated Source Articles Strip (Real Article Rows with Inline Actions)
							 * ================================================================ */}
							{showSourceStrip && (
								<section
									aria-label="本期收录原文清单"
									className={`mt-10 overflow-hidden rounded-2xl border ${
										isCustomPaper
											? ""
											: "border-stone-200/80 bg-stone-50/70 dark:border-stone-800/80 dark:bg-stone-900/40"
									}`}
									style={cardSurfaceStyle}
								>
									<button
										type="button"
										onClick={toggleSourcesExpanded}
										aria-expanded={sourcesExpanded}
										className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:scale-[0.995] ${
											isCustomPaper
												? "hover:opacity-85"
												: "hover:bg-stone-100/70 dark:hover:bg-stone-800/40"
										}`}
									>
										<div
											className={`flex items-center gap-2 text-xs font-semibold ${
												isCustomPaper ? "" : "text-stone-700 dark:text-stone-200"
											}`}
											style={headingStyle}
										>
											<BookOpen
												className={`h-4 w-4 ${isCustomPaper ? "" : "text-orange-500"}`}
												style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
											/>
											<span>本期收录原文清单</span>
											<span
												className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
													isCustomPaper
														? "bg-[var(--reader-code-bg)] text-[var(--reader-fg)]"
														: "bg-stone-200/80 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
												}`}
											>
												{sourceStripArticles.length || orderedArticleIds.length} 篇
											</span>
											{typeof unreadCount === "number" && unreadCount > 0 && (
												<span className="rounded-full bg-orange-100 px-2 py-0.5 text-[10.5px] font-semibold text-orange-700 tabular-nums dark:bg-orange-500/20 dark:text-orange-300">
													{unreadCount} 未读
												</span>
											)}
										</div>
										<ChevronDown
											className={`h-4 w-4 transition-transform duration-150 ${
												isCustomPaper ? "text-[var(--reader-muted)]" : "text-stone-400"
											} ${sourcesExpanded ? "rotate-180" : ""}`}
										/>
									</button>

									{sourcesExpanded && (
										<div
											className={`border-t ${
												isCustomPaper
													? "border-[var(--reader-border)]"
													: "border-stone-200/70 dark:border-stone-800/70"
											}`}
										>
											{isLoadingDetail && sourceStripArticles.length === 0 ? (
												<div className="animate-pulse space-y-2.5 p-4">
													{Array.from({ length: Math.min(4, orderedArticleIds.length || 3) }).map((_, i) => (
														<div
															key={i}
															className={`h-11 rounded-xl ${
																isCustomPaper ? "bg-[var(--reader-code-bg)]" : "bg-stone-200/60 dark:bg-stone-800/70"
															}`}
														/>
													))}
												</div>
											) : sourceStripArticles.length > 0 ? (
												<div
													className={`divide-y ${
														isCustomPaper
															? "divide-[var(--reader-border)]"
															: "divide-stone-200/60 dark:divide-stone-800/70"
													}`}
												>
													{sourceStripArticles.map((article, idx) => {
														const contentTypeLabel = article.ai_content_type
															? CONTENT_TYPE_LABELS[article.ai_content_type]
															: null;
														return (
															<div
																key={article.id}
																className={`flex items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
																	isCustomPaper
																		? "hover:opacity-90"
																		: "bg-white/75 hover:bg-orange-50/40 dark:bg-stone-950/35 dark:hover:bg-stone-900/80"
																}`}
															>
																<button
																	type="button"
																	onClick={() => openArticle(article.id)}
																	className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
																>
																	<span
																		className={`mt-1 shrink-0 text-[10px] font-semibold tabular-nums ${
																			isCustomPaper ? "text-[var(--reader-muted)]" : "text-stone-400"
																		}`}
																	>
																		A{idx + 1}
																	</span>
																	<div className="mt-0.5 shrink-0">
																		<ArticleFavicon url={article.feed_icon_url} title={article.feed_title} />
																	</div>
																	<div className="min-w-0 flex-1">
																		<div
																			className={`line-clamp-1 text-[13px] leading-snug ${
																				article.is_read
																					? isCustomPaper
																						? "text-[var(--reader-muted)]"
																						: "font-normal text-stone-500 dark:text-stone-400"
																					: isCustomPaper
																						? "font-semibold text-[var(--reader-heading)]"
																						: "font-semibold text-stone-900 dark:text-stone-100"
																			}`}
																		>
																			{article.title_zh || article.title}
																		</div>
																		<div
																			className={`mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] ${
																				isCustomPaper ? "text-[var(--reader-muted)]" : "text-stone-500 dark:text-stone-400"
																			}`}
																		>
																			<span className="max-w-[160px] truncate">{article.feed_title}</span>
																			{contentTypeLabel && (
																				<span className="rounded bg-stone-100 px-1 py-0.5 text-[10px] dark:bg-stone-800">
																					{contentTypeLabel}
																				</span>
																			)}
																			{article.ai_score !== null && (
																				<span
																					className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${getScoreTierClasses(
																						article.ai_score,
																						isCustomPaper,
																						isLightPaper,
																					)}`}
																				>
																					{article.ai_score}★
																				</span>
																			)}
																			{article.published_at ? (
																				<span className="tabular-nums opacity-75">
																					{formatRelativeTime(article.published_at)}
																				</span>
																			) : null}
																		</div>
																	</div>
																</button>

																<div className="flex shrink-0 items-center gap-0.5">
																	{onToggleArticleStar && (
																		<button
																			type="button"
																			onClick={() => onToggleArticleStar(article)}
																			aria-label={article.is_starred ? "取消星标" : "星标"}
																			title={article.is_starred ? "取消星标" : "加入星标"}
																			className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-amber-500 dark:hover:bg-stone-800"
																		>
																			<Star
																				className={`h-3.5 w-3.5 ${
																					article.is_starred ? "fill-amber-400 text-amber-500" : ""
																				}`}
																			/>
																		</button>
																	)}
																	{onToggleArticleRead && (
																		<button
																			type="button"
																			onClick={() => onToggleArticleRead(article)}
																			aria-label={article.is_read ? "标为未读" : "标为已读"}
																			title={article.is_read ? "标为未读" : "标为已读"}
																			className="flex h-7 w-7 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-emerald-600 dark:hover:bg-stone-800"
																		>
																			{article.is_read ? (
																				<CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
																			) : (
																				<Circle className="h-3.5 w-3.5" />
																			)}
																		</button>
																	)}
																</div>
															</div>
														);
													})}
												</div>
											) : (
												<div className="p-4 text-xs text-stone-400">
													暂无可展示的原文元数据（文章可能已被清理）。
												</div>
											)}
										</div>
									)}
								</section>
							)}
						</article>
					) : (
						<div
							className={`flex h-full flex-col items-center justify-center px-6 text-center ${
								isCustomPaper ? "" : "text-stone-400"
							}`}
							style={mutedStyle}
						>
							<Sparkles className="mb-3.5 h-10 w-10 opacity-30" />
							<p
								className={`text-sm font-medium ${isCustomPaper ? "" : "text-stone-500 dark:text-stone-400"}`}
								style={isCustomPaper ? { color: "var(--reader-fg)" } : undefined}
							>
								每天自动汇总过去 24 小时的高分精选，也可随时定制生成周报或专题简报
							</p>
							<p className="mt-1.5 text-xs leading-relaxed">
								点击右上角「生成今日简报」或「生成选项」立即体验
							</p>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
