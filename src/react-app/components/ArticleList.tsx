import {
	AlertCircle,
	Archive,
	ArrowUp,
	CheckCheck,
	CheckCircle2,
	Circle,
	Clock,
	ExternalLink,
	Filter,
	Languages,
	Layers,
	LayoutList,
	Loader2,
	Mail,
	Menu,
	MessageSquare,
	PanelLeftOpen,
	Plus,
	RefreshCw,
	RotateCcw,
	Rows3,
	Search,
	Sparkles,
	Star,
	ThumbsDown,
	X,
} from "lucide-react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AiContentType,
	AiScoreFlag,
	ArticleSortMode,
	ArticleSummary,
	ReaderListDensity,
	ReaderPreferences,
} from "../../shared/types";
import { formatRelativeTime } from "../lib/api";
import { prefersReducedMotion } from "../lib/motion";
import { articleTelemetry } from "../lib/telemetry";
import { SegmentedControl } from "./ui";

type ListDensity = ReaderListDensity;

const LIST_DENSITY_KEY = "cf-rss-list-density";
const READER_PREFS_STORAGE_KEY = "cf-rss-reader-prefs";
const READER_PREFS_EVENT = "cf-rss-reader-prefs-changed";

const HIGH_SIGNAL_FLAG_BADGES: Partial<
	Record<AiScoreFlag, { label: string; title: string; className: string }>
> = {
	clickbait: {
		label: "标题党",
		title: "AI 提示：标题可能存在夸大或吸引点击倾向",
		className:
			"bg-rose-50 text-rose-700 ring-1 ring-rose-200/80 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-500/30",
	},
	promotional: {
		label: "推广",
		title: "AI 提示：内容偏向营销、软文或商业推广",
		className:
			"bg-amber-50 text-amber-700 ring-1 ring-amber-200/80 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30",
	},
	truncated_snippet: {
		label: "摘要源",
		title: "AI 提示：原始 RSS 仅提供截断摘要，可进入正文抓取全文",
		className:
			"bg-sky-50 text-sky-700 ring-1 ring-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:ring-sky-500/30",
	},
};

function getDateBucketLabel(unixSec: number, todayStartSec: number): string {
	const diffDays = Math.floor((todayStartSec - unixSec) / 86400);
	if (unixSec >= todayStartSec) return "今天";
	if (diffDays === 0) return "昨天";
	if (diffDays === 1) return "前天";
	return "更早";
}

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchHighlightRegex(query: string): RegExp | null {
	const trimmed = query.trim();
	if (!trimmed) return null;
	const terms = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)))
		.slice(0, 6)
		.sort((a, b) => b.length - a.length);
	if (terms.length === 0) return null;
	return new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
}

function renderHighlightedText(text: string, regex: RegExp | null): ReactNode {
	if (!regex || !text) return text;
	const parts = text.split(regex);
	if (parts.length <= 1) return text;
	return parts.map((part, idx) =>
		idx % 2 === 1 ? (
			<mark
				key={idx}
				className="rounded-xs bg-amber-200/80 px-0.5 text-inherit dark:bg-amber-500/30 dark:text-amber-100"
			>
				{part}
			</mark>
		) : (
			part
		),
	);
}

function ListFeedFavicon({ url, title }: { url?: string | null; title: string }) {
	const [broken, setBroken] = useState(false);
	useEffect(() => {
		setBroken(false);
	}, [url]);

	if (!url || broken) return null;
	return (
		<img
			src={url}
			alt=""
			aria-hidden="true"
			title={title}
			width={14}
			height={14}
			loading="lazy"
			decoding="async"
			referrerPolicy="no-referrer"
			onError={() => setBroken(true)}
			className="h-3.5 w-3.5 shrink-0 rounded-xs object-cover ring-1 ring-black/5 dark:ring-white/10"
		/>
	);
}

function ArticleCoverThumbnail({ url }: { url?: string | null }) {
	const [broken, setBroken] = useState(false);
	useEffect(() => {
		setBroken(false);
	}, [url]);

	if (!url || broken) return null;
	return (
		<img
			src={url}
			alt=""
			aria-hidden="true"
			loading="lazy"
			decoding="async"
			referrerPolicy="no-referrer"
			onError={() => setBroken(true)}
			className="h-16 w-20 shrink-0 rounded-lg bg-stone-100 object-cover ring-1 ring-black/5 sm:h-[68px] sm:w-[88px] dark:bg-stone-800 dark:ring-white/10"
		/>
	);
}

const SORT_MODE_OPTIONS: ReadonlyArray<{ value: ArticleSortMode; label: string }> = [
	{ value: "latest", label: "最新" },
	{ value: "score", label: "评分优先" },
];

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

function getListScoreBadgeClass(score: number): string {
	if (score >= 5) {
		return "bg-amber-100 text-amber-800 ring-1 ring-amber-300/75 dark:bg-amber-500/22 dark:text-amber-300 dark:ring-amber-400/35";
	}
	if (score === 4) {
		return "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300";
	}
	if (score === 3) {
		return "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400";
	}
	return "bg-stone-100/65 text-stone-400 dark:bg-stone-800/55 dark:text-stone-500";
}

function loadListDensity(): ListDensity {
	if (typeof window === "undefined") return "comfortable";
	try {
		const rawPrefs = localStorage.getItem(READER_PREFS_STORAGE_KEY);
		if (rawPrefs) {
			const parsed = JSON.parse(rawPrefs) as Partial<ReaderPreferences>;
			if (parsed.listDensity === "compact" || parsed.listDensity === "comfortable") {
				return parsed.listDensity;
			}
		}
		return localStorage.getItem(LIST_DENSITY_KEY) === "compact" ? "compact" : "comfortable";
	} catch {
		return "comfortable";
	}
}

function persistListDensity(next: ListDensity): void {
	if (typeof window === "undefined") return;
	try {
		localStorage.setItem(LIST_DENSITY_KEY, next);
		const rawPrefs = localStorage.getItem(READER_PREFS_STORAGE_KEY);
		const existing = rawPrefs ? (JSON.parse(rawPrefs) as Partial<ReaderPreferences>) : {};
		const merged = { ...existing, listDensity: next };
		localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify(merged));
		window.dispatchEvent(new CustomEvent(READER_PREFS_EVENT, { detail: merged }));
	} catch {
		// Ignore storage quota errors
	}
}

interface ArticleListProps {
	title: string;
	articles: ArticleSummary[];
	selectedId: string | null;
	onSelect: (article: ArticleSummary) => void;
	isLoading: boolean;
	isFetching?: boolean;
	error?: string | null;
	onRetry?: () => void;
	searchQuery: string;
	onSearchChange: (q: string) => void;
	onClearSearch?: () => void;
	onSearchCompositionStart?: () => void;
	onSearchCompositionEnd?: (value: string) => void;
	searchInputRef: RefObject<HTMLInputElement | null>;
	scrollContainerRef?: RefObject<HTMLDivElement | null>;
	isUnreadView?: boolean;
	unreadOnly: boolean;
	onToggleUnreadOnly: () => void;
	isSingleFeedView?: boolean;
	includeDuplicates?: boolean;
	hiddenDuplicateCount?: number;
	onToggleIncludeDuplicates?: () => void;
	sortMode?: ArticleSortMode;
	onSortModeChange?: (mode: ArticleSortMode) => void;
	onMarkAllRead: () => void;
	onRefreshCurrent?: () => void;
	isRefreshing?: boolean;
	onResyncCurrent?: () => void;
	isResyncing?: boolean;
	newArticlesCount?: number;
	isLoadingNewArticles?: boolean;
	onLoadNewArticles?: () => void;
	hasMore?: boolean;
	isLoadingMore?: boolean;
	onLoadMore?: () => void;
	onQuickToggleRead?: (article: ArticleSummary) => void;
	onQuickToggleStar?: (article: ArticleSummary) => void;
	onQuickDislike?: (article: ArticleSummary) => void;
	onCatchUpArticles?: (articleIds: string[]) => void;
	readSourceFilter?: "auto_decay" | null;
	onToggleAutoArchived?: () => void;
	autoArchivedCount?: number;
	windowDays?: 3 | 7 | null;
	onChangeWindowDays?: (days: 3 | 7 | null) => void;
	onOpenAddFeed?: () => void;
	onOpenMobileMenu: () => void;
	sidebarCollapsed?: boolean;
	onToggleSidebar?: () => void;
	width?: number;
	instantSwitch?: boolean;
	listDensity?: ListDensity;
}

export function ArticleList({
	title,
	articles,
	selectedId,
	onSelect,
	isLoading,
	isFetching = false,
	error = null,
	onRetry,
	searchQuery,
	onSearchChange,
	onClearSearch,
	onSearchCompositionStart,
	onSearchCompositionEnd,
	searchInputRef,
	scrollContainerRef,
	isUnreadView = false,
	unreadOnly,
	onToggleUnreadOnly,
	isSingleFeedView = false,
	includeDuplicates = false,
	hiddenDuplicateCount = 0,
	onToggleIncludeDuplicates,
	sortMode = "latest",
	onSortModeChange,
	onMarkAllRead,
	onRefreshCurrent,
	isRefreshing,
	onResyncCurrent,
	isResyncing,
	newArticlesCount = 0,
	isLoadingNewArticles = false,
	onLoadNewArticles,
	hasMore = false,
	isLoadingMore = false,
	onLoadMore,
	onQuickToggleRead,
	onQuickToggleStar,
	onQuickDislike,
	onCatchUpArticles,
	readSourceFilter = null,
	onToggleAutoArchived,
	autoArchivedCount = 0,
	windowDays = null,
	onChangeWindowDays,
	onOpenAddFeed,
	onOpenMobileMenu,
	sidebarCollapsed = false,
	onToggleSidebar,
	width,
	instantSwitch = false,
	listDensity: controlledListDensity,
}: ArticleListProps) {
	const [internalDensity, setInternalDensity] = useState<ListDensity>(() => controlledListDensity ?? loadListDensity());
	const [expandedSiblingsId, setExpandedSiblingsId] = useState<string | null>(null);
	const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
	const internalScrollRef = useRef<HTMLDivElement | null>(null);
	const activeScrollRef = scrollContainerRef ?? internalScrollRef;
	const touchSwipeRef = useRef<{ id: string; x: number; y: number } | null>(null);
	const lastSwipeAtRef = useRef(0);

	const density: ListDensity = controlledListDensity ?? internalDensity;

	useEffect(() => {
		if (controlledListDensity) {
			setInternalDensity(controlledListDensity);
		}
	}, [controlledListDensity]);

	useEffect(() => {
		const syncDensity = (e?: Event) => {
			if (e instanceof CustomEvent && e.detail && typeof e.detail === "object") {
				const detailDensity = (e.detail as Partial<ReaderPreferences>).listDensity;
				if (detailDensity === "compact" || detailDensity === "comfortable") {
					setInternalDensity(detailDensity);
					return;
				}
			}
			setInternalDensity(loadListDensity());
		};
		window.addEventListener(READER_PREFS_EVENT, syncDensity);
		window.addEventListener("storage", syncDensity);
		return () => {
			window.removeEventListener(READER_PREFS_EVENT, syncDensity);
			window.removeEventListener("storage", syncDensity);
		};
	}, []);

	const handleToggleDensity = useCallback(() => {
		const next: ListDensity = density === "comfortable" ? "compact" : "comfortable";
		setInternalDensity(next);
		persistListDensity(next);
	}, [density]);

	const searchHighlightRegex = useMemo(() => buildSearchHighlightRegex(searchQuery), [searchQuery]);

	const registerCardRef = useCallback((id: string, el: HTMLDivElement | null) => {
		if (el) {
			cardRefs.current.set(id, el);
		} else {
			cardRefs.current.delete(id);
		}
	}, []);

	// Keep the currently selected article visible when navigating with j/k
	useEffect(() => {
		if (!selectedId) return;
		const cardEl = cardRefs.current.get(selectedId);
		if (!cardEl) return;
		cardEl.scrollIntoView({
			block: "nearest",
			behavior: instantSwitch || prefersReducedMotion() ? "auto" : "smooth",
		});
	}, [selectedId, instantSwitch]);

	// Infinite scroll observer for loading subsequent pages seamlessly
	useEffect(() => {
		if (!hasMore || !onLoadMore || isLoadingMore || isLoading) return;
		const sentinel = loadMoreSentinelRef.current;
		if (!sentinel || typeof IntersectionObserver === "undefined") return;

		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					onLoadMore();
				}
			},
			{
				root: activeScrollRef.current,
				rootMargin: "240px 0px",
			},
		);
		observer.observe(sentinel);
		return () => observer.disconnect();
	}, [hasMore, onLoadMore, isLoadingMore, isLoading, activeScrollRef, articles.length]);

	// Implicit impression observer: records confirmed visibility (>=50% visible for >=1s on active tab)
	useEffect(() => {
		if (
			isLoading ||
			readSourceFilter === "auto_decay" ||
			typeof IntersectionObserver === "undefined"
		) {
			return;
		}
		const rootEl = activeScrollRef.current;
		if (!rootEl) return;

		const unreadNeedImpression = new Set<string>();
		for (const item of articles) {
			if (!item.is_read && !item.first_impressed_at) {
				unreadNeedImpression.add(item.id);
			}
		}
		if (unreadNeedImpression.size === 0) return;

		const timers = new Map<string, number>();
		const clearTimer = (id: string) => {
			const t = timers.get(id);
			if (t !== undefined) {
				window.clearTimeout(t);
				timers.delete(id);
			}
		};

		const observer = new IntersectionObserver(
			(entries) => {
				const visibleTab = document.visibilityState === "visible";
				for (const entry of entries) {
					const el = entry.target as HTMLElement;
					const id = el.dataset.articleId;
					if (!id) continue;

					if (entry.isIntersecting && entry.intersectionRatio >= 0.5 && visibleTab) {
						if (!timers.has(id)) {
							const timer = window.setTimeout(() => {
								timers.delete(id);
								articleTelemetry.recordImpression(id);
								observer.unobserve(el);
							}, 1000);
							timers.set(id, timer);
						}
					} else {
						clearTimer(id);
					}
				}
			},
			{
				root: rootEl,
				threshold: [0, 0.5],
			},
		);

		for (const id of unreadNeedImpression) {
			const el = cardRefs.current.get(id);
			if (el) observer.observe(el);
		}

		const onVisibilityChange = () => {
			if (document.visibilityState !== "visible") {
				for (const timer of timers.values()) {
					window.clearTimeout(timer);
				}
				timers.clear();
			}
		};
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			for (const timer of timers.values()) {
				window.clearTimeout(timer);
			}
			timers.clear();
			observer.disconnect();
		};
	}, [articles, isLoading, readSourceFilter, activeScrollRef]);

	const showDateDividers = sortMode === "latest" && readSourceFilter !== "auto_decay";
	const dateGroupsMeta = useMemo(() => {
		if (!showDateDividers || articles.length === 0) {
			return new Map<number, { label: string; unreadAboveIds: string[] }>();
		}
		const now = new Date();
		const todayStartSec = Math.floor(
			new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000,
		);
		const map = new Map<number, { label: string; unreadAboveIds: string[] }>();
		const unreadAbove: string[] = [];
		let prevLabel: string | null = null;
		for (let i = 0; i < articles.length; i++) {
			const item = articles[i];
			const label = getDateBucketLabel(item.published_at, todayStartSec);
			if (label !== prevLabel) {
				map.set(i, {
					label,
					unreadAboveIds: i > 0 ? [...unreadAbove] : [],
				});
				prevLabel = label;
			}
			if (!item.is_read) {
				unreadAbove.push(item.id);
			}
		}
		return map;
	}, [articles, showDateDividers]);

	const hasActiveSearch = searchQuery.trim().length > 0;
	const showUnreadFilterBadge = unreadOnly && !isUnreadView && readSourceFilter !== "auto_decay";
	const showAutoArchivedChip = Boolean(onToggleAutoArchived) && (autoArchivedCount > 0 || readSourceFilter === "auto_decay");
	const showWindowChips = Boolean(onChangeWindowDays) && readSourceFilter !== "auto_decay";
	const showDuplicatesToggle =
		Boolean(isSingleFeedView && onToggleIncludeDuplicates) && (hiddenDuplicateCount > 0 || includeDuplicates);
	const canMarkAllRead = articles.length > 0 && !isLoading;
	const sectionStyle = width
		? ({ "--list-width": `${width}px` } as CSSProperties)
		: undefined;

	return (
		<section
			style={sectionStyle}
			className={`flex h-full w-full flex-col border-r border-stone-200/80 bg-stone-50/90 dark:border-stone-800/80 dark:bg-stone-900/30 ${
				width ? "md:w-[var(--list-width)]" : "md:w-80 lg:w-[360px] xl:w-[392px]"
			}`}
		>
			{/* Top Header Bar (fixed 56px datum height) */}
			<div className="safe-top shrink-0 border-b border-stone-200/80 bg-white/85 backdrop-blur-md dark:border-stone-800/80 dark:bg-stone-950/85">
				<div className="flex h-14 items-center justify-between gap-2 px-4">
					<div className="flex min-w-0 items-center gap-2">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						{sidebarCollapsed && onToggleSidebar && (
							<button
								type="button"
								onClick={onToggleSidebar}
								title="展开侧边栏 ([)"
								aria-label="展开侧边栏"
								className="-ml-1.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] md:flex dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
							>
								<PanelLeftOpen className="h-4 w-4" />
							</button>
						)}
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							{title}
						</h2>
					</div>
					<div className="flex shrink-0 items-center gap-0.5">
						{!isUnreadView && (
							<button
								type="button"
								onClick={onToggleUnreadOnly}
								title={unreadOnly ? "显示全部文章 (u)" : "仅看未读 (u)"}
								aria-label={unreadOnly ? "显示全部文章" : "仅看未读"}
								aria-pressed={unreadOnly}
								className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
									unreadOnly
										? "bg-orange-500/15 text-orange-600 dark:bg-orange-500/20 dark:text-orange-400"
										: "text-stone-500 hover:bg-stone-200/70 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
								}`}
							>
								<Filter className="h-4 w-4" />
							</button>
						)}
						<button
							type="button"
							onClick={handleToggleDensity}
							title={density === "compact" ? "切换舒适视图" : "切换紧凑视图"}
							aria-label={density === "compact" ? "切换舒适视图" : "切换紧凑视图"}
							className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
								density === "compact"
									? "bg-stone-200/80 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
									: "text-stone-500 hover:bg-stone-200/70 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
							}`}
						>
							{density === "compact" ? <LayoutList className="h-4 w-4" /> : <Rows3 className="h-4 w-4" />}
						</button>
						{onRefreshCurrent && (
							<button
								type="button"
								onClick={onRefreshCurrent}
								disabled={isRefreshing || isResyncing}
								title="刷新当前订阅源 (r)"
								aria-label="刷新当前订阅源"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
							>
								<RefreshCw className={`h-4 w-4 ${isRefreshing ? "animate-spin text-orange-500" : ""}`} />
							</button>
						)}
						{onResyncCurrent && (
							<button
								type="button"
								onClick={onResyncCurrent}
								disabled={isRefreshing || isResyncing}
								title="重拉并恢复 RSS 原文（覆盖已有文章正文）"
								aria-label="重拉并恢复 RSS 原文"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-orange-600 active:scale-[0.97] disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-orange-400"
							>
								<RotateCcw className={`h-4 w-4 ${isResyncing ? "animate-spin text-orange-500" : ""}`} />
							</button>
						)}
						<button
							type="button"
							onClick={onMarkAllRead}
							disabled={!canMarkAllRead}
							title="全部标为已读 (Shift+A)"
							aria-label="全部标为已读"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<CheckCheck className="h-4 w-4" />
						</button>
					</div>
				</div>
			</div>

			{/* Dedicated Search Bar (16px on mobile to prevent iOS Safari auto-zoom) */}
			<div className="shrink-0 border-b border-stone-200/70 px-3 py-2.5 dark:border-stone-800/70">
				<div className="relative">
					<Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-stone-400" />
					<input
						ref={searchInputRef}
						type="text"
						inputMode="search"
						value={searchQuery}
						onChange={(e) => onSearchChange(e.target.value)}
						onCompositionStart={onSearchCompositionStart}
						onCompositionEnd={(e) => onSearchCompositionEnd?.(e.currentTarget.value)}
						placeholder="搜索标题、AI 摘要、正文预览"
						className="h-9 w-full rounded-lg border border-stone-200/90 bg-white pr-9 pl-9 text-base text-stone-800 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:ring-2 focus:ring-orange-500/15 sm:text-[13px] dark:border-stone-800 dark:bg-stone-900/90 dark:text-stone-100 dark:placeholder:text-stone-500 dark:focus:border-orange-500 dark:focus:ring-orange-500/20"
					/>
					{searchQuery ? (
						<button
							type="button"
							onClick={() => {
								if (onClearSearch) onClearSearch();
								else onSearchChange("");
							}}
							aria-label="清空搜索"
							title="清空搜索 (Esc)"
							className="absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-stone-400 transition hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
						>
							<X className="h-3.5 w-3.5" />
						</button>
					) : (
						<kbd
							aria-hidden="true"
							className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 items-center justify-center rounded border border-stone-200 bg-stone-100/90 px-1.5 py-0.5 font-mono text-[10px] font-medium text-stone-400 sm:inline-flex dark:border-stone-700 dark:bg-stone-800/80 dark:text-stone-500"
						>
							/
						</kbd>
					)}
				</div>

				{(hasActiveSearch ||
					showUnreadFilterBadge ||
					showAutoArchivedChip ||
					showWindowChips ||
					showDuplicatesToggle ||
					onSortModeChange) && (
					<div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
						<div className="flex min-w-0 flex-wrap items-center gap-1.5">
							{hasActiveSearch && (
								<span className="inline-flex items-center gap-1 rounded-full bg-orange-500/10 px-2 py-0.5 font-medium text-orange-700 dark:bg-orange-500/20 dark:text-orange-300">
									<span className="max-w-[140px] truncate">搜索：{searchQuery.trim()}</span>
									<button
										type="button"
										onClick={() => (onClearSearch ? onClearSearch() : onSearchChange(""))}
										aria-label="清除搜索条件"
										className="rounded-full p-0.5 hover:bg-orange-500/20"
									>
										<X className="h-2.5 w-2.5" />
									</button>
								</span>
							)}
							{showUnreadFilterBadge && (
								<span className="inline-flex items-center gap-1 rounded-full bg-stone-200/80 px-2 py-0.5 font-medium text-stone-700 dark:bg-stone-800 dark:text-stone-300">
									<span>仅看未读</span>
									<button
										type="button"
										onClick={onToggleUnreadOnly}
										aria-label="取消仅看未读"
										className="rounded-full p-0.5 hover:bg-stone-300/80 dark:hover:bg-stone-700"
									>
										<X className="h-2.5 w-2.5" />
									</button>
								</span>
							)}
							{showWindowChips && onChangeWindowDays && (
								<>
									{([3, 7] as const).map((days) => {
										const activeWindow = windowDays === days;
										return (
											<button
												key={days}
												type="button"
												onClick={() => onChangeWindowDays(activeWindow ? null : days)}
												aria-pressed={activeWindow}
												className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium transition active:scale-[0.97] ${
													activeWindow
														? "bg-orange-500/15 text-orange-700 ring-1 ring-orange-400/40 dark:bg-orange-500/20 dark:text-orange-300"
														: "border border-stone-200/90 bg-white text-stone-600 hover:border-orange-300 hover:text-orange-600 dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-300"
												}`}
											>
												近 {days} 天
											</button>
										);
									})}
								</>
							)}
							{showAutoArchivedChip && onToggleAutoArchived && (
								<button
									type="button"
									onClick={onToggleAutoArchived}
									aria-pressed={readSourceFilter === "auto_decay"}
									title="查看系统近期自动软归档的文章，可随时标回未读或收藏"
									className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition active:scale-[0.97] ${
										readSourceFilter === "auto_decay"
											? "bg-amber-500/15 text-amber-800 ring-1 ring-amber-400/50 dark:bg-amber-500/20 dark:text-amber-300"
											: "border border-stone-200/90 bg-white text-stone-600 hover:border-amber-300 hover:text-amber-700 dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-300"
									}`}
								>
									<Archive className="h-2.5 w-2.5 shrink-0" />
									<span>
										近期自动归档{autoArchivedCount > 0 ? ` (${autoArchivedCount})` : ""}
									</span>
								</button>
							)}
							{showDuplicatesToggle && onToggleIncludeDuplicates && (
								includeDuplicates ? (
									<span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
										<Layers className="h-2.5 w-2.5 shrink-0" />
										<span>含重复项</span>
										<button
											type="button"
											onClick={onToggleIncludeDuplicates}
											aria-label="隐藏已合并重复"
											title="隐藏已合并重复"
											className="rounded-full p-0.5 hover:bg-amber-500/20"
										>
											<X className="h-2.5 w-2.5" />
										</button>
									</span>
								) : (
									<button
										type="button"
										onClick={onToggleIncludeDuplicates}
										title="点击展开该源中被合并到其它主文章的重复条目"
										className="inline-flex items-center gap-1 rounded-full border border-stone-200/90 bg-white px-2 py-0.5 font-medium text-stone-600 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-300 dark:hover:border-orange-500/50 dark:hover:text-orange-400"
									>
										<Layers className="h-2.5 w-2.5 shrink-0 text-stone-400" />
										<span>已折叠 {hiddenDuplicateCount} 篇重复</span>
									</button>
								)
							)}
							{isFetching && !isLoading && (
								<Loader2 className="h-3 w-3 animate-spin text-stone-400" aria-label="更新中" />
							)}
						</div>

						{onSortModeChange && (
							<SegmentedControl<ArticleSortMode>
								options={SORT_MODE_OPTIONS}
								value={sortMode}
								onChange={onSortModeChange}
								size="xs"
								ariaLabel="文章排序方式"
								className="ml-auto shrink-0"
							/>
						)}
					</div>
				)}
			</div>

			{/* Scrollable Area + Floating New Articles Pill */}
			<div className="relative min-h-0 flex-1 overflow-hidden">
				{newArticlesCount > 0 && onLoadNewArticles && (
					<div className="pointer-events-none absolute inset-x-0 top-2.5 z-20 flex justify-center px-3">
						<button
							type="button"
							onClick={onLoadNewArticles}
							disabled={isLoadingNewArticles}
							className="anim-pill-enter pointer-events-auto flex h-8 items-center justify-center gap-1.5 rounded-full bg-orange-500 px-3.5 text-xs font-semibold text-white shadow-md ring-1 ring-orange-600/20 transition hover:bg-orange-600 active:scale-[0.97] disabled:opacity-60"
						>
							{isLoadingNewArticles ? (
								<RefreshCw className="h-3.5 w-3.5 animate-spin" />
							) : (
								<ArrowUp className="h-3.5 w-3.5" />
							)}
							<span>有 {newArticlesCount} 篇新文章</span>
						</button>
					</div>
				)}

				<div ref={activeScrollRef} className="safe-bottom h-full overflow-y-auto p-2.5">
					{isLoading ? (
						<div className="space-y-2">
							{Array.from({ length: 6 }).map((_, i) => (
								<div
									key={i}
									className="animate-pulse space-y-2.5 rounded-xl border border-stone-200/60 bg-white/80 p-3.5 dark:border-stone-800/60 dark:bg-stone-900/40"
								>
									<div className="h-3 w-1/3 rounded bg-stone-200/90 dark:bg-stone-800" />
									<div className="h-4 w-5/6 rounded bg-stone-200/90 dark:bg-stone-800" />
									{density === "comfortable" && (
										<div className="h-3 w-full rounded bg-stone-100 dark:bg-stone-800/60" />
									)}
								</div>
							))}
						</div>
					) : error && articles.length === 0 ? (
						<div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center">
							<div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-red-50 text-red-500 dark:bg-red-950/40 dark:text-red-400">
								<AlertCircle className="h-5 w-5" />
							</div>
							<p className="text-sm font-semibold text-stone-700 dark:text-stone-200">文章列表加载失败</p>
							<p className="mt-1.5 max-w-[240px] text-xs leading-relaxed text-stone-500 dark:text-stone-400">
								{error}
							</p>
							{onRetry && (
								<button
									type="button"
									onClick={onRetry}
									className="mt-4 flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97]"
								>
									<RefreshCw className="h-3.5 w-3.5" />
									<span>重新加载</span>
								</button>
							)}
						</div>
					) : articles.length === 0 ? (
						<div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center text-stone-400">
							{hasActiveSearch ? (
								<>
									<Search className="mb-3 h-8 w-8 opacity-40" />
									<p className="text-sm font-medium text-stone-600 dark:text-stone-300">未找到匹配的文章</p>
									<p className="mt-1.5 text-xs leading-relaxed">
										当前关键词「{searchQuery.trim()}」没有命中任何标题或摘要
									</p>
									<button
										type="button"
										onClick={() => (onClearSearch ? onClearSearch() : onSearchChange(""))}
										className="mt-4 flex h-8 items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
									>
										<X className="h-3.5 w-3.5" />
										<span>清空搜索词</span>
									</button>
								</>
							) : showUnreadFilterBadge ? (
								<>
									<CheckCircle2 className="mb-3 h-8 w-8 text-emerald-500/70" />
									<p className="text-sm font-medium text-stone-600 dark:text-stone-300">当前范围没有未读文章</p>
									<p className="mt-1.5 text-xs leading-relaxed">可以切回全部文章查看历史记录</p>
									<button
										type="button"
										onClick={onToggleUnreadOnly}
										className="mt-4 flex h-8 items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
									>
										<span>显示全部文章</span>
									</button>
								</>
							) : isUnreadView ? (
								<>
									<CheckCircle2 className="mb-3 h-9 w-9 text-emerald-500/75" />
									<p className="text-sm font-semibold text-stone-700 dark:text-stone-200">全部未读已清空</p>
									<p className="mt-1.5 text-xs leading-relaxed">Inbox Zero 达成，享受清爽的阅读时光</p>
								</>
							) : (
								<>
									<Sparkles className="mb-3 h-8 w-8 opacity-40" />
									<p className="text-sm font-medium text-stone-500 dark:text-stone-400">暂无文章</p>
									<p className="mt-1.5 text-xs leading-relaxed">试试刷新订阅源或添加新的 RSS 源</p>
									<div className="mt-4 flex flex-wrap items-center justify-center gap-2">
										{onRefreshCurrent && (
											<button
												type="button"
												onClick={onRefreshCurrent}
												disabled={isRefreshing}
												className="flex h-8 items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
											>
												<RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
												<span>刷新当前源</span>
											</button>
										)}
										{onOpenAddFeed && (
											<button
												type="button"
												onClick={onOpenAddFeed}
												className="flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97]"
											>
												<Plus className="h-3.5 w-3.5" />
												<span>添加订阅源</span>
											</button>
										)}
									</div>
								</>
							)}
						</div>
					) : (
						<div className={density === "compact" ? "space-y-1.5" : "space-y-2"}>
							{readSourceFilter === "auto_decay" && onToggleAutoArchived && (
								<div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200/80 bg-amber-50/75 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200">
									<span>以下为系统自动软归档文章，随时可点回未读或加星标。</span>
									<button
										type="button"
										onClick={onToggleAutoArchived}
										className="shrink-0 font-semibold text-amber-700 hover:underline dark:text-amber-300"
									>
										返回列表
									</button>
								</div>
							)}
							{articles.map((article, articleIndex) => {
								const dividerMeta = dateGroupsMeta.get(articleIndex);
								const active = article.id === selectedId;
								const primaryTitle = article.title_zh || article.title;
								const secondaryTitle = article.title_zh && article.title_zh !== article.title ? article.title : null;
								const isFilteredMuted =
									article.feed_tier === "filter" &&
									!article.is_boosted &&
									(article.ai_score === null || article.ai_score < 4);
								const siblingCount = article.dedup_sibling_count ?? 0;
								const siblingFeeds = article.dedup_sibling_feeds ?? [];
								const isSiblingsExpanded = expandedSiblingsId === article.id;
								const isMergedDuplicate = Boolean(article.canonical_article_id);
								const discussionUrl = article.dedup_comments_url || article.comments_url || null;
								const readingMinutes =
									typeof article.reading_time_min === "number" && article.reading_time_min > 0
										? article.reading_time_min
										: null;
								const warningFlags = (article.ai_meta?.flags ?? []).filter((flag) =>
									Boolean(HIGH_SIGNAL_FLAG_BADGES[flag]),
								);
								const authorText = article.author?.trim() || null;
								const showCoverThumb = density === "comfortable" && Boolean(article.cover_image_url);
								const hasSecondaryMeta = Boolean(
									authorText ||
										readingMinutes ||
										isMergedDuplicate ||
										article.is_boosted ||
										isFilteredMuted ||
										(article.ai_content_type && article.ai_content_type !== "other") ||
										article.has_translation ||
										siblingCount > 0 ||
										discussionUrl ||
										warningFlags.length > 0,
								);

								return (
									<div key={article.id}>
										{dividerMeta && (
											<div
												className={`flex items-center justify-between gap-2 px-1 text-[11px] font-medium text-stone-400 dark:text-stone-500 ${
													articleIndex === 0 ? "pt-0.5 pb-1.5" : "pt-2.5 pb-1.5"
												}`}
											>
												<span>{dividerMeta.label}</span>
												{dividerMeta.unreadAboveIds.length > 0 && onCatchUpArticles && (
													<button
														type="button"
														onClick={() => onCatchUpArticles(dividerMeta.unreadAboveIds)}
														className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-stone-500 transition hover:bg-stone-200/80 hover:text-orange-600 active:scale-[0.97] dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-orange-400"
													>
														<CheckCheck className="h-3 w-3" />
														<span>标以上已读 ({dividerMeta.unreadAboveIds.length})</span>
													</button>
												)}
											</div>
										)}
										<div
											data-article-id={article.id}
											ref={(el) => registerCardRef(article.id, el)}
											role="button"
											tabIndex={0}
											aria-current={active ? "true" : undefined}
											onTouchStart={(e) => {
												if (e.touches.length !== 1) return;
												touchSwipeRef.current = {
													id: article.id,
													x: e.touches[0].clientX,
													y: e.touches[0].clientY,
												};
											}}
											onTouchEnd={(e) => {
												const start = touchSwipeRef.current;
												touchSwipeRef.current = null;
												if (!start || start.id !== article.id || e.changedTouches.length !== 1) return;
												const dx = e.changedTouches[0].clientX - start.x;
												const dy = e.changedTouches[0].clientY - start.y;
												if (Math.abs(dy) <= 24 && Math.abs(dx) >= 68) {
													lastSwipeAtRef.current = Date.now();
													if (dx > 0) {
														onQuickToggleStar?.(article);
													} else {
														onQuickToggleRead?.(article);
													}
												}
											}}
											onClick={() => {
												if (Date.now() - lastSwipeAtRef.current < 350) return;
												onSelect(article);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													onSelect(article);
												}
											}}
											className={`group relative block w-full cursor-pointer rounded-xl border text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-orange-500/40 ${
												density === "compact" ? "px-3 py-2.5" : "p-3.5"
											} ${
												active
													? "border-orange-200/90 bg-orange-50/90 shadow-2xs dark:border-orange-500/35 dark:bg-orange-950/35"
													: isMergedDuplicate
														? "border-stone-200/50 bg-stone-50/80 opacity-85 hover:border-stone-300/80 hover:bg-white hover:opacity-100 dark:border-stone-800/60 dark:bg-stone-900/35 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/80"
														: "border-stone-200/60 bg-white/90 hover:border-stone-300/80 hover:bg-white dark:border-stone-800/70 dark:bg-stone-900/50 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/90"
											}`}
										>
											{/* Desktop Hover Quick Actions */}
											{(onQuickToggleRead || onQuickToggleStar || onQuickDislike || article.url) && (
												<div
													onClick={(e) => e.stopPropagation()}
													className="pointer-events-none absolute top-2 right-2 z-10 hidden items-center gap-0.5 rounded-lg border border-stone-200/80 bg-white/95 p-0.5 opacity-0 shadow-xs backdrop-blur-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 md:flex dark:border-stone-700/80 dark:bg-stone-900/95"
												>
													{onQuickToggleRead && (
														<button
															type="button"
															onClick={() => onQuickToggleRead(article)}
															title={article.is_read ? "标为未读 (m)" : "标为已读 (m)"}
															aria-label={article.is_read ? "标为未读" : "标为已读"}
															className="flex h-6 w-6 items-center justify-center rounded-md text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.95] dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
														>
															{article.is_read ? (
																<Circle className="h-3.5 w-3.5 text-orange-500" />
															) : (
																<CheckCircle2 className="h-3.5 w-3.5" />
															)}
														</button>
													)}
													{onQuickToggleStar && (
														<button
															type="button"
															onClick={() => onQuickToggleStar(article)}
															title={article.is_starred ? "取消星标 (s)" : "加入星标 (s)"}
															aria-label={article.is_starred ? "取消星标" : "加入星标"}
															className="flex h-6 w-6 items-center justify-center rounded-md text-stone-500 transition hover:bg-stone-100 hover:text-amber-500 active:scale-[0.95] dark:text-stone-400 dark:hover:bg-stone-800"
														>
															<Star
																className={`h-3.5 w-3.5 ${
																	article.is_starred ? "anim-icon-pop fill-amber-400 text-amber-400" : ""
																}`}
															/>
														</button>
													)}
													{onQuickDislike && (
														<button
															type="button"
															onClick={() => onQuickDislike(article)}
															title="无感，减少这类推荐"
															aria-label="无感"
															className="flex h-6 w-6 items-center justify-center rounded-md text-stone-500 transition hover:bg-rose-50 hover:text-rose-600 active:scale-[0.95] dark:text-stone-400 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
														>
															<ThumbsDown className="h-3.5 w-3.5" />
														</button>
													)}
													{article.url && (
														<a
															href={article.url}
															target="_blank"
															rel="noopener noreferrer"
															onClick={() => articleTelemetry.recordOutboundClick(article.id)}
															title="新标签打开原文 (o)"
															aria-label="新标签打开原文"
															className="flex h-6 w-6 items-center justify-center rounded-md text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.95] dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
														>
															<ExternalLink className="h-3.5 w-3.5" />
														</a>
													)}
												</div>
											)}

										{/* Top Meta Row: kept lean so feed title never gets crushed on narrow 320px panes */}
										<div
											className={`flex items-center justify-between gap-2 text-[11px] text-stone-500 dark:text-stone-400 ${
												density === "compact" ? "mb-1" : "mb-1.5"
											}`}
										>
											<div className="flex min-w-0 flex-1 items-center gap-1.5">
												{!article.is_read && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-500" />}
												<ListFeedFavicon
													url={article.feed_icon_url}
													title={article.feed_title || "订阅源"}
												/>
												{article.feed_type === "newsletter" && <Mail className="h-3 w-3 shrink-0 text-amber-500" />}
												<span className="truncate font-medium">{article.feed_title || "订阅源"}</span>
											</div>
											<div className="flex shrink-0 items-center gap-1 tabular-nums">
												{article.ai_score !== null && (
													<span
														title={
															typeof article.ai_score_100 === "number"
																? `AI 评分 ${article.ai_score}★ (${article.ai_score_100}/100)`
																: `AI 评分 ${article.ai_score}★`
														}
														className={`rounded-md px-1.5 py-0.5 text-[10px] leading-none font-semibold ${getListScoreBadgeClass(
															article.ai_score,
														)}`}
													>
														{article.ai_score}★
													</span>
												)}
												{article.is_starred && <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-400" />}
												<span className="whitespace-nowrap text-stone-400 dark:text-stone-500">
													{formatRelativeTime(article.published_at)}
												</span>
											</div>
										</div>

										{/* Title + Excerpt + Optional Right-Aligned Cover Thumbnail */}
										<div className={showCoverThumb ? "flex items-start gap-3" : ""}>
											<div className="min-w-0 flex-1">
												<h3
													className={`line-clamp-2 tracking-[-0.005em] ${
														density === "compact" ? "text-[13.5px] leading-[1.4]" : "text-[14px] leading-[1.45]"
													} ${
														article.is_read
															? "font-normal text-stone-600 dark:text-stone-400"
															: "font-semibold text-stone-900 dark:text-stone-100"
													}`}
												>
													{renderHighlightedText(primaryTitle, searchHighlightRegex)}
												</h3>

												{density === "comfortable" && secondaryTitle && (
													<p className="mt-1 line-clamp-1 text-[11.5px] leading-snug text-stone-400 dark:text-stone-500">
														{renderHighlightedText(secondaryTitle, searchHighlightRegex)}
													</p>
												)}

												{/* AI TL;DR or Excerpt (hidden in compact mode for fast headline triage) */}
												{density === "comfortable" && (
													<p className="mt-1.5 line-clamp-2 text-[12.5px] leading-[1.55] text-stone-500 dark:text-stone-400">
														{article.ai_tldr ? (
															<>
																<span className="mr-1 font-medium text-orange-600 dark:text-orange-400">AI:</span>
																{renderHighlightedText(article.ai_tldr, searchHighlightRegex)}
															</>
														) : article.excerpt ? (
															renderHighlightedText(article.excerpt, searchHighlightRegex)
														) : (
															"点击阅读正文…"
														)}
													</p>
												)}
											</div>

											{showCoverThumb && <ArticleCoverThumbnail url={article.cover_image_url} />}
										</div>

										{/* Secondary Meta Strip (wraps cleanly on narrow panes; mobile-friendly +N sources) */}
										{hasSecondaryMeta && (
											<div
												className={`flex flex-wrap items-center gap-1.5 text-[10.5px] text-stone-400 dark:text-stone-500 ${
													density === "compact" ? "mt-1.5" : "mt-2"
												}`}
											>
												{authorText && (
													<span
														title={`作者：${authorText}`}
														className="max-w-[112px] truncate text-stone-500 dark:text-stone-400"
													>
														{authorText}
													</span>
												)}
												{readingMinutes !== null && (
													<span
														title={`预计阅读约 ${readingMinutes} 分钟`}
														className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-stone-100/90 px-1.5 py-0.5 text-[10px] leading-none font-medium text-stone-500 tabular-nums dark:bg-stone-800/80 dark:text-stone-400"
													>
														<Clock className="h-2.5 w-2.5 shrink-0 opacity-75" />
														<span>{density === "compact" ? `${readingMinutes}m` : `${readingMinutes} 分钟`}</span>
													</span>
												)}
												{article.is_boosted ? (
													<span
														title="命中必看规则"
														className="rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
													>
														必看
													</span>
												) : isFilteredMuted ? (
													<span
														title="来自「仅看精选」源，未达 4★ 已在主未读流静默"
														className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] leading-none font-medium text-stone-400 dark:bg-stone-800 dark:text-stone-500"
													>
														静默
													</span>
												) : null}
												{article.ai_content_type && article.ai_content_type !== "other" && (
													<span className="rounded-md bg-stone-100/90 px-1.5 py-0.5 text-[10px] leading-none font-medium text-stone-500 dark:bg-stone-800/90 dark:text-stone-400">
														{CONTENT_TYPE_LABELS[article.ai_content_type]}
													</span>
												)}
												{warningFlags.map((flag) => {
													const badge = HIGH_SIGNAL_FLAG_BADGES[flag];
													if (!badge) return null;
													return (
														<span
															key={flag}
															title={badge.title}
															className={`rounded-md px-1.5 py-0.5 text-[10px] leading-none font-medium ${badge.className}`}
														>
															{badge.label}
														</span>
													);
												})}
												{isMergedDuplicate && (
													<span
														title={
															article.canonical_feed_title
																? `已合并至「${article.canonical_feed_title}」的主文章`
																: "已合并至其它订阅源的主文章"
														}
														className="max-w-[130px] truncate rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] leading-none font-medium text-stone-500 dark:bg-stone-800 dark:text-stone-400"
													>
														已合并 · {article.canonical_feed_title || "主文章"}
													</span>
												)}
												{siblingCount > 0 && (
													<button
														type="button"
														onClick={(e) => {
															e.stopPropagation();
															setExpandedSiblingsId((prev) => (prev === article.id ? null : article.id));
														}}
														aria-expanded={isSiblingsExpanded}
														title={
															siblingFeeds.length > 0
																? `点击查看同报道来源：${siblingFeeds.join("、")}`
																: `已合并 ${siblingCount} 篇重复来源`
														}
														className={`inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums transition active:scale-[0.97] ${
															isSiblingsExpanded
																? "bg-orange-100 text-orange-700 ring-1 ring-orange-300/70 dark:bg-orange-500/20 dark:text-orange-300 dark:ring-orange-500/40"
																: "bg-stone-200/75 text-stone-600 hover:bg-stone-200 dark:bg-stone-800 dark:text-stone-300 dark:hover:bg-stone-700"
														}`}
													>
														<Layers className="h-2.5 w-2.5 shrink-0 opacity-75" />
														<span>+{siblingCount} 源</span>
													</button>
												)}
												{article.has_translation && (
													<span
														title="已缓存双语译文"
														className="inline-flex shrink-0 items-center text-sky-500"
													>
														<Languages className="h-3 w-3" />
													</span>
												)}
												{discussionUrl && (
													<a
														href={discussionUrl}
														target="_blank"
														rel="noopener noreferrer"
														onClick={(e) => {
															e.stopPropagation();
															articleTelemetry.recordOutboundClick(article.id);
														}}
														title="打开社区讨论串"
														aria-label="打开社区讨论串"
														className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-stone-400 transition hover:bg-stone-200/80 hover:text-orange-600 dark:text-stone-500 dark:hover:bg-stone-800 dark:hover:text-orange-400"
													>
														<MessageSquare className="h-3 w-3" />
													</a>
												)}
											</div>
										)}

										{/* Mobile & Desktop Expandable Sibling Sources Drawer */}
										{isSiblingsExpanded && siblingCount > 0 && (
											<div
												onClick={(e) => e.stopPropagation()}
												className="mt-2 rounded-lg border border-stone-200/80 bg-stone-50/90 px-2.5 py-2 text-[11px] text-stone-600 dark:border-stone-700/80 dark:bg-stone-900/90 dark:text-stone-300"
											>
												<div className="mb-1 flex items-center justify-between gap-2">
													<span className="font-medium text-stone-500 dark:text-stone-400">
														同报道已合并来源（+{siblingCount}）
													</span>
													<button
														type="button"
														onClick={() => setExpandedSiblingsId(null)}
														aria-label="收起同报道来源"
														className="rounded p-0.5 text-stone-400 hover:bg-stone-200/70 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
													>
														<X className="h-3 w-3" />
													</button>
												</div>
												{siblingFeeds.length > 0 ? (
													<div className="flex flex-wrap gap-1">
														{siblingFeeds.map((feedName, idx) => (
															<span
																key={`${feedName}-${idx}`}
																className="max-w-full truncate rounded-md border border-stone-200/80 bg-white px-1.5 py-0.5 text-[10.5px] text-stone-700 dark:border-stone-700 dark:bg-stone-800 dark:text-stone-200"
															>
																{feedName}
															</span>
														))}
													</div>
												) : (
													<p className="text-[10.5px] text-stone-500 dark:text-stone-400">
														已自动合并 {siblingCount} 篇重复来源，打开正文可查看完整对比与拆分。
													</p>
												)}
											</div>
										)}
										</div>
									</div>
								);
							})}

							{/* Infinite Scroll Sentinel & Load More Footer */}
							<div ref={loadMoreSentinelRef} className="pt-2 pb-4 text-center">
								{hasMore && onLoadMore ? (
									<button
										type="button"
										onClick={onLoadMore}
										disabled={isLoadingMore}
										className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-stone-200/80 bg-white/80 px-4 text-xs font-medium text-stone-600 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:opacity-60 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-orange-500/50 dark:hover:text-orange-400"
									>
										{isLoadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />}
										<span>{isLoadingMore ? "正在加载更多…" : "加载更多文章"}</span>
									</button>
								) : (
									<p className="text-[11px] text-stone-400 dark:text-stone-600">
										已显示全部 {articles.length} 篇文章
									</p>
								)}
							</div>
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
