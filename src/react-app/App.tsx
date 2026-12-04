import {
	type InfiniteData,
	keepPreviousData,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { PanelLeftOpen, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArticleDetail, ArticleSummary, Feed, Folder } from "../shared/types";
import { ArticleList } from "./components/ArticleList";
import { ArticleReader } from "./components/ArticleReader";
import { DigestView } from "./components/DigestView";
import { FeedHealthView } from "./components/FeedHealthView";
import {
	AddFeedModal,
	CreateFolderModal,
	EditFeedModal,
	FolderPolicyModal,
	OpmlModal,
	SettingsModal,
} from "./components/Modals";
import { type RefreshAllProgress, Sidebar } from "./components/Sidebar";
import { ConfirmDialog, ShortcutsModal } from "./components/ui";
import { api, type FeedCounts } from "./lib/api";
import {
	ARTICLES_PAGE_SIZE,
	buildRefreshFeedBatches,
	computeRetainedArticleIndex,
	flattenArticlePages,
	resolveVisibleArticles,
	type RetainedArticleState,
} from "./lib/article-list";
import { runViewTransition, scrollSmooth, syncDocumentTheme, usePresence } from "./lib/motion";
import {
	buildRoutePath,
	ensureInitialHistoryState,
	getCurrentHistoryState,
	isSameSelection,
	type NavSelection,
	type OverlayKind,
	type ParsedRoute,
	parseRoutePath,
	pushHistoryEntry,
	readCurrentRoute,
	replaceHistoryEntry,
} from "./lib/navigation";

type ArticlesPage = { articles: ArticleSummary[]; has_more: boolean; synced_at: number };
type ArticlesInfiniteData = InfiniteData<ArticlesPage, number>;
type FeedsCache = { feeds: Feed[]; counts: FeedCounts };
type FoldersCache = { folders: Folder[] };
type ArticleDetailCache = { article: ArticleDetail };

interface ToastAction {
	label: string;
	onClick: () => void;
}

interface ToastItem {
	id: number;
	msg: string;
	tone: "info" | "error";
	action?: ToastAction;
	onDismiss?: () => void;
	durationMs: number;
}

interface PendingMarkAllRead {
	payload: { feedId?: string; folderId?: string; view?: string };
	articlesSnapshots: Array<[readonly unknown[], ArticlesInfiniteData | undefined]>;
	feedsSnapshot: FeedsCache | undefined;
	foldersSnapshot: FoldersCache | undefined;
	retainedSnapshot: RetainedArticleState | null;
}

const SIDEBAR_COLLAPSED_KEY = "cf-rss-sidebar-collapsed";
const LIST_WIDTH_KEY = "cf-rss-list-width";
const MIN_LIST_WIDTH = 280;
const MAX_LIST_WIDTH = 540;
const MIN_READER_WIDTH = 320;
const SEARCH_DEBOUNCE_MS = 280;

function loadInitialSidebarCollapsed(): boolean {
	if (typeof window === "undefined") return false;
	try {
		const saved = localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
		if (saved === "true") return true;
		if (saved === "false") return false;
		// Default to collapsed on medium tablet/split-screen viewports so the reader isn't crushed
		return window.innerWidth >= 768 && window.innerWidth < 1024;
	} catch {
		return false;
	}
}

function loadInitialListWidth(): number | undefined {
	if (typeof window === "undefined") return undefined;
	try {
		const raw = localStorage.getItem(LIST_WIDTH_KEY);
		if (!raw) return undefined;
		const parsed = Number(raw);
		if (!Number.isFinite(parsed)) return undefined;
		return Math.min(MAX_LIST_WIDTH, Math.max(MIN_LIST_WIDTH, Math.round(parsed)));
	} catch {
		return undefined;
	}
}

export function App() {
	const queryClient = useQueryClient();
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const listScrollRef = useRef<HTMLDivElement | null>(null);
	const listPaneRef = useRef<HTMLDivElement | null>(null);
	const savedListScrollTopRef = useRef(0);

	const initialRouteRef = useRef<ParsedRoute | null>(null);
	if (!initialRouteRef.current) {
		initialRouteRef.current = readCurrentRoute();
	}

	const [selection, setSelection] = useState<NavSelection>(() => initialRouteRef.current!.selection);
	const selectionRef = useRef<NavSelection>(selection);
	selectionRef.current = selection;
	const [selectedArticleId, setSelectedArticleId] = useState<string | null>(() => initialRouteRef.current!.articleId);
	const [retainedArticle, setRetainedArticle] = useState<RetainedArticleState | null>(null);
	const [instantSwitch, setInstantSwitch] = useState(false);

	// Search with debounce + IME composition guard
	const [searchInput, setSearchInput] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const isComposingRef = useRef(false);
	const searchDebounceTimerRef = useRef<number | null>(null);

	const [unreadOnly, setUnreadOnly] = useState(true);
	const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadInitialSidebarCollapsed);
	const [listWidth, setListWidth] = useState<number | undefined>(loadInitialListWidth);
	const [isResizingList, setIsResizingList] = useState(false);

	// Overlays & dialogs
	const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
	const [showAddFeed, setShowAddFeed] = useState(false);
	const [showCreateFolder, setShowCreateFolder] = useState(false);
	const [editingFeed, setEditingFeed] = useState<Feed | null>(null);
	const [editingFolder, setEditingFolder] = useState<Folder | null>(null);
	const [showOpml, setShowOpml] = useState(false);
	const [showSettings, setShowSettings] = useState(false);
	const [showShortcuts, setShowShortcuts] = useState(false);
	const [confirmResyncFeedId, setConfirmResyncFeedId] = useState<string | null>(null);
	const [healthDays, setHealthDays] = useState(30);

	// Toast with ref-managed timer, hover pause, action button, and exit presence
	const [toast, setToast] = useState<ToastItem | null>(null);
	const toastRef = useRef<ToastItem | null>(null);
	const lastToastRef = useRef<ToastItem | null>(null);
	if (toast) lastToastRef.current = toast;
	const toastPresence = usePresence(Boolean(toast), 160);
	const toastSeqRef = useRef(0);
	const toastTimerRef = useRef<number | null>(null);
	const toastRemainingRef = useRef(0);
	const toastStartedAtRef = useRef(0);
	const toastPausedRef = useRef(false);

	const [refreshProgress, setRefreshProgress] = useState<RefreshAllProgress | null>(null);
	const cancelRefreshAllRef = useRef(false);
	const isRefreshingAllRef = useRef(false);
	const lastKeyboardNavRef = useRef(0);
	const pendingMarkAllReadRef = useRef<PendingMarkAllRead | null>(null);

	// Touch gesture refs for mobile swipe-to-close drawer and edge swipe-back from reader
	const drawerTouchStartRef = useRef<{ x: number; y: number } | null>(null);
	const readerTouchStartRef = useRef<{ x: number; y: number } | null>(null);

	const [darkMode, setDarkMode] = useState(() => {
		if (typeof window === "undefined") return false;
		const saved = localStorage.getItem("cf-rss-theme");
		if (saved) return saved === "dark";
		return window.matchMedia("(prefers-color-scheme: dark)").matches;
	});

	useEffect(() => {
		syncDocumentTheme(darkMode);
		try {
			localStorage.setItem("cf-rss-theme", darkMode ? "dark" : "light");
		} catch {
			// Ignore storage quota errors
		}
	}, [darkMode]);

	useEffect(() => {
		try {
			localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? "true" : "false");
		} catch {
			// Ignore storage quota errors
		}
	}, [sidebarCollapsed]);

	useEffect(() => {
		try {
			if (listWidth === undefined) {
				localStorage.removeItem(LIST_WIDTH_KEY);
			} else {
				localStorage.setItem(LIST_WIDTH_KEY, String(listWidth));
			}
		} catch {
			// Ignore storage quota errors
		}
	}, [listWidth]);

	const clearToastTimer = useCallback(() => {
		if (toastTimerRef.current !== null) {
			window.clearTimeout(toastTimerRef.current);
			toastTimerRef.current = null;
		}
	}, []);

	const consumeToastOnDismiss = useCallback((item: ToastItem | null) => {
		if (!item?.onDismiss) return;
		const fn = item.onDismiss;
		item.onDismiss = undefined;
		fn();
	}, []);

	const dismissToast = useCallback(
		(invokeOnDismiss = true) => {
			clearToastTimer();
			toastPausedRef.current = false;
			const prev = toastRef.current;
			toastRef.current = null;
			setToast(null);
			if (invokeOnDismiss) {
				consumeToastOnDismiss(prev);
			} else if (prev) {
				prev.onDismiss = undefined;
			}
		},
		[clearToastTimer, consumeToastOnDismiss],
	);

	const scheduleToastDismiss = useCallback(
		(item: ToastItem, durationMs: number) => {
			clearToastTimer();
			toastRemainingRef.current = durationMs;
			toastStartedAtRef.current = Date.now();
			toastTimerRef.current = window.setTimeout(() => {
				toastTimerRef.current = null;
				if (toastRef.current?.id === item.id) {
					toastRef.current = null;
					setToast(null);
					consumeToastOnDismiss(item);
				}
			}, durationMs);
		},
		[clearToastTimer, consumeToastOnDismiss],
	);

	const notify = useCallback(
		(
			msg: string,
			tone: "info" | "error" = "info",
			options?: { action?: ToastAction; durationMs?: number; onDismiss?: () => void },
		) => {
			const prev = toastRef.current;
			const id = ++toastSeqRef.current;
			const durationMs = options?.durationMs ?? (options?.action ? 5000 : tone === "error" ? 4500 : 3500);
			const nextItem: ToastItem = {
				id,
				msg,
				tone,
				action: options?.action,
				onDismiss: options?.onDismiss,
				durationMs,
			};
			toastPausedRef.current = false;
			toastRef.current = nextItem;
			setToast(nextItem);
			scheduleToastDismiss(nextItem, durationMs);
			if (prev) {
				consumeToastOnDismiss(prev);
			}
		},
		[scheduleToastDismiss, consumeToastOnDismiss],
	);

	const pauseToastTimer = useCallback(() => {
		if (!toastRef.current || toastPausedRef.current) return;
		toastPausedRef.current = true;
		if (toastTimerRef.current !== null) {
			window.clearTimeout(toastTimerRef.current);
			toastTimerRef.current = null;
			const elapsed = Date.now() - toastStartedAtRef.current;
			toastRemainingRef.current = Math.max(800, toastRemainingRef.current - elapsed);
		}
	}, []);

	const resumeToastTimer = useCallback(() => {
		const current = toastRef.current;
		if (!current || !toastPausedRef.current) return;
		toastPausedRef.current = false;
		scheduleToastDismiss(current, Math.max(800, toastRemainingRef.current));
	}, [scheduleToastDismiss]);

	useEffect(() => {
		return () => {
			clearToastTimer();
			if (searchDebounceTimerRef.current !== null) {
				window.clearTimeout(searchDebounceTimerRef.current);
			}
		};
	}, [clearToastTimer]);

	const handleSearchChange = useCallback((value: string) => {
		setSearchInput(value);
		if (searchDebounceTimerRef.current !== null) {
			window.clearTimeout(searchDebounceTimerRef.current);
			searchDebounceTimerRef.current = null;
		}
		if (isComposingRef.current) return;
		if (value === "") {
			setDebouncedSearch("");
			return;
		}
		searchDebounceTimerRef.current = window.setTimeout(() => {
			searchDebounceTimerRef.current = null;
			setDebouncedSearch(value);
		}, SEARCH_DEBOUNCE_MS);
	}, []);

	const handleSearchCompositionStart = useCallback(() => {
		isComposingRef.current = true;
	}, []);

	const handleSearchCompositionEnd = useCallback((value: string) => {
		isComposingRef.current = false;
		setSearchInput(value);
		if (searchDebounceTimerRef.current !== null) {
			window.clearTimeout(searchDebounceTimerRef.current);
		}
		searchDebounceTimerRef.current = window.setTimeout(() => {
			searchDebounceTimerRef.current = null;
			setDebouncedSearch(value);
		}, 120);
	}, []);

	const handleClearSearch = useCallback(() => {
		if (searchDebounceTimerRef.current !== null) {
			window.clearTimeout(searchDebounceTimerRef.current);
			searchDebounceTimerRef.current = null;
		}
		isComposingRef.current = false;
		setSearchInput("");
		setDebouncedSearch("");
	}, []);

	const clearAllOverlays = useCallback(() => {
		setMobileDrawerOpen(false);
		setShowAddFeed(false);
		setShowCreateFolder(false);
		setEditingFeed(null);
		setEditingFolder(null);
		setShowOpml(false);
		setShowSettings(false);
		setShowShortcuts(false);
	}, []);

	const foldersQuery = useQuery({
		queryKey: ["folders"],
		queryFn: api.getFolders,
		refetchOnWindowFocus: true,
		refetchInterval: 60_000,
		refetchIntervalInBackground: false,
	});
	const feedsQuery = useQuery({
		queryKey: ["feeds"],
		queryFn: api.getFeeds,
		refetchOnWindowFocus: true,
		refetchInterval: 60_000,
		refetchIntervalInBackground: false,
	});
	const settingsQuery = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });

	const feedsRef = useRef<Feed[]>([]);
	feedsRef.current = feedsQuery.data?.feeds ?? [];
	const foldersRef = useRef<Folder[]>([]);
	foldersRef.current = foldersQuery.data?.folders ?? [];

	// Initialize History state on mount and sync React state with browser back/forward gestures
	useEffect(() => {
		if (initialRouteRef.current) {
			ensureInitialHistoryState(initialRouteRef.current);
		}

		const onPopState = () => {
			const historyState = getCurrentHistoryState();
			const parsed = parseRoutePath(window.location.pathname);

			if (!prevArticleIdRef.current && parsed.articleId && listScrollRef.current) {
				savedListScrollTopRef.current = listScrollRef.current.scrollTop;
			}

			if (!isSameSelection(selectionRef.current, parsed.selection)) {
				setSelection(parsed.selection);
				setUnreadOnly(true);
			}
			const isMobileReturningToList =
				Boolean(prevArticleIdRef.current) &&
				!parsed.articleId &&
				typeof window !== "undefined" &&
				window.innerWidth < 768;
			if (isMobileReturningToList) {
				runViewTransition(() => {
					setSelectedArticleId(null);
				}, "vt-back");
			} else {
				setSelectedArticleId(parsed.articleId);
			}

			if (historyState?.layer === "overlay") {
				const kind = historyState.overlay;
				if (kind === "edit-feed") {
					const matchedFeed = historyState.targetId
						? feedsRef.current.find((f) => f.id === historyState.targetId) ?? null
						: null;
					if (matchedFeed) {
						clearAllOverlays();
						setEditingFeed(matchedFeed);
					} else {
						// Gracefully exit unrecoverable overlay so empty overlay never blocks shortcuts
						clearAllOverlays();
						replaceHistoryEntry(
							{ __cfRss: true, layer: parsed.articleId ? "article" : "list" },
							window.location.pathname,
						);
					}
					return;
				}
				if (kind === "edit-folder") {
					const matchedFolder = historyState.targetId
						? foldersRef.current.find((f) => f.id === historyState.targetId) ?? null
						: null;
					if (matchedFolder) {
						clearAllOverlays();
						setEditingFolder(matchedFolder);
					} else {
						clearAllOverlays();
						replaceHistoryEntry(
							{ __cfRss: true, layer: parsed.articleId ? "article" : "list" },
							window.location.pathname,
						);
					}
					return;
				}

				setMobileDrawerOpen(kind === "drawer");
				setShowAddFeed(kind === "add-feed");
				setShowCreateFolder(kind === "create-folder");
				setShowOpml(kind === "opml");
				setShowSettings(kind === "settings");
				setShowShortcuts(kind === "shortcuts");
				setEditingFeed(null);
				setEditingFolder(null);
			} else {
				clearAllOverlays();
			}
		};

		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, [clearAllOverlays]);

	// Restore ArticleList scroll position when returning from an article (especially on mobile where list was display:none)
	const prevArticleIdRef = useRef<string | null>(selectedArticleId);
	useLayoutEffect(() => {
		const returnedToList = prevArticleIdRef.current !== null && selectedArticleId === null;
		prevArticleIdRef.current = selectedArticleId;
		if (!returnedToList) return;

		const targetTop = savedListScrollTopRef.current;
		if (listScrollRef.current) {
			listScrollRef.current.scrollTop = targetTop;
		}
		const rafId = window.requestAnimationFrame(() => {
			if (listScrollRef.current) {
				listScrollRef.current.scrollTop = targetTop;
			}
		});
		return () => window.cancelAnimationFrame(rafId);
	}, [selectedArticleId]);

	const openOverlay = useCallback(
		(overlay: OverlayKind, payload?: { feed?: Feed; folder?: Folder }) => {
			clearAllOverlays();
			let targetId: string | undefined;
			if (overlay === "drawer") setMobileDrawerOpen(true);
			else if (overlay === "add-feed") setShowAddFeed(true);
			else if (overlay === "create-folder") setShowCreateFolder(true);
			else if (overlay === "edit-feed" && payload?.feed) {
				setEditingFeed(payload.feed);
				targetId = payload.feed.id;
			} else if (overlay === "edit-folder" && payload?.folder) {
				setEditingFolder(payload.folder);
				targetId = payload.folder.id;
			} else if (overlay === "opml") setShowOpml(true);
			else if (overlay === "settings") setShowSettings(true);
			else if (overlay === "shortcuts") setShowShortcuts(true);

			const currentState = getCurrentHistoryState();
			const nextState = {
				__cfRss: true as const,
				layer: "overlay" as const,
				overlay,
				...(targetId ? { targetId } : {}),
				inApp: true as const,
			};
			if (currentState?.layer === "overlay") {
				replaceHistoryEntry(nextState, window.location.pathname);
			} else {
				pushHistoryEntry(nextState, window.location.pathname);
			}
		},
		[clearAllOverlays],
	);

	const closeOverlay = useCallback(() => {
		clearAllOverlays();
		const currentState = getCurrentHistoryState();
		if (currentState?.layer === "overlay" && currentState.inApp) {
			window.history.back();
		} else if (currentState?.layer === "overlay") {
			replaceHistoryEntry(
				{ __cfRss: true, layer: selectedArticleId ? "article" : "list" },
				window.location.pathname,
			);
		}
	}, [clearAllOverlays, selectedArticleId]);

	const handleOpenSettings = useCallback(() => {
		if (settingsQuery.data) {
			openOverlay("settings");
			return;
		}
		if (settingsQuery.isError) {
			notify("设置加载失败，正在重试…", "error");
		} else {
			notify("正在加载设置，请稍候…");
		}
		void settingsQuery.refetch().then((res) => {
			if (res.data) {
				openOverlay("settings");
			} else {
				notify("设置加载失败，请检查网络后重试", "error");
			}
		});
	}, [settingsQuery, openOverlay, notify]);

	const navigateToSelection = useCallback(
		(nextSelection: NavSelection) => {
			clearAllOverlays();
			savedListScrollTopRef.current = 0;
			if (listScrollRef.current) {
				listScrollRef.current.scrollTop = 0;
			}

			const nextPath = buildRoutePath(nextSelection, null);
			const currentState = getCurrentHistoryState();

			setSelection(nextSelection);
			setUnreadOnly(true);
			setSelectedArticleId(null);
			setRetainedArticle(null);
			setInstantSwitch(false);
			queryClient.invalidateQueries({ queryKey: ["articles"] });

			if (currentState?.layer === "overlay") {
				if (nextPath === window.location.pathname) {
					if (currentState.inApp) {
						window.history.back();
					} else {
						replaceHistoryEntry({ __cfRss: true, layer: "list" }, nextPath);
					}
				} else {
					replaceHistoryEntry({ __cfRss: true, layer: "list", inApp: true }, nextPath);
				}
			} else if (nextPath !== window.location.pathname) {
				pushHistoryEntry({ __cfRss: true, layer: "list", inApp: true }, nextPath);
			}
		},
		[clearAllOverlays, queryClient],
	);

	const isDigestMode = selection.kind === "view" && selection.view === "digest";
	const isHealthMode = selection.kind === "view" && selection.view === "health";
	const isFullWidthView = isDigestMode || isHealthMode;
	const isUnreadView = selection.kind === "view" && selection.view === "unread";
	const isUnreadFiltered = isUnreadView || unreadOnly;
	const trimmedDebouncedSearch = debouncedSearch.trim();
	const listScopeKey = useMemo(
		() => JSON.stringify({ selection, searchQuery: trimmedDebouncedSearch, unreadOnly }),
		[selection, trimmedDebouncedSearch, unreadOnly],
	);

	useEffect(() => {
		setRetainedArticle(null);
	}, [listScopeKey]);

	const articlesQuery = useInfiniteQuery<
		ArticlesPage,
		Error,
		ArticlesInfiniteData,
		readonly unknown[],
		number
	>({
		queryKey: ["articles", selection, trimmedDebouncedSearch, unreadOnly],
		enabled: !isFullWidthView,
		initialPageParam: 0,
		placeholderData: keepPreviousData,
		queryFn: ({ pageParam }) =>
			api.getArticles({
				view: selection.kind === "view" ? selection.view : "all",
				feedId: selection.kind === "feed" ? selection.feedId : null,
				folderId: selection.kind === "folder" ? selection.folderId : null,
				q: trimmedDebouncedSearch || undefined,
				unreadOnly,
				limit: ARTICLES_PAGE_SIZE,
				offset: pageParam,
			}),
		getNextPageParam: (lastPage, allPages) => {
			if (!lastPage.has_more) return undefined;
			return allPages.reduce((sum, page) => sum + page.articles.length, 0);
		},
	});

	const articleDetailQuery = useQuery({
		queryKey: ["article", selectedArticleId],
		enabled: Boolean(selectedArticleId) && !isFullWidthView,
		queryFn: () => api.getArticle(selectedArticleId!),
	});

	const rawArticles = useMemo(
		() => flattenArticlePages(articlesQuery.data?.pages),
		[articlesQuery.data?.pages],
	);

	const articles = useMemo(
		() =>
			resolveVisibleArticles({
				rawArticles,
				isUnreadFiltered,
				selectedArticleId,
				retainedArticle,
				scopeKey: listScopeKey,
				activeDetail: articleDetailQuery.data?.article,
			}),
		[rawArticles, isUnreadFiltered, selectedArticleId, retainedArticle, listScopeKey, articleDetailQuery.data?.article],
	);

	const activeArticleFeedId = useMemo(() => {
		if (!selectedArticleId || isFullWidthView) return null;
		const detail = articleDetailQuery.data?.article;
		if (detail && detail.id === selectedArticleId) return detail.feed_id;
		const fromList = articles.find((a) => a.id === selectedArticleId);
		return fromList?.feed_id ?? null;
	}, [selectedArticleId, isFullWidthView, articleDetailQuery.data?.article, articles]);

	const digestsQuery = useQuery({
		queryKey: ["digests"],
		enabled: isDigestMode,
		queryFn: api.getDigests,
	});

	const feedHealthQuery = useQuery({
		queryKey: ["feed-health", healthDays],
		enabled: isHealthMode,
		queryFn: () => api.getFeedHealth(healthDays),
	});

	const articlesSyncedAt = articlesQuery.data?.pages[0]?.synced_at ?? null;
	const latestGlobalFetchedAt = feedsQuery.data?.counts.latest_fetched_at ?? 0;
	const hasPotentialNewArticles =
		!isFullWidthView && articlesSyncedAt !== null && latestGlobalFetchedAt > articlesSyncedAt;

	const articleUpdatesQuery = useQuery({
		queryKey: [
			"article-updates",
			selection,
			trimmedDebouncedSearch,
			unreadOnly,
			articlesSyncedAt,
			latestGlobalFetchedAt,
		],
		enabled: hasPotentialNewArticles,
		staleTime: 0,
		queryFn: () =>
			api.getArticleUpdates({
				since: articlesSyncedAt!,
				view: selection.kind === "view" ? selection.view : "all",
				feedId: selection.kind === "feed" ? selection.feedId : null,
				folderId: selection.kind === "folder" ? selection.folderId : null,
				q: trimmedDebouncedSearch || undefined,
				unreadOnly,
			}),
	});

	const newArticlesCount = hasPotentialNewArticles ? (articleUpdatesQuery.data?.count ?? 0) : 0;

	const handleLoadNewArticles = useCallback(async () => {
		await articlesQuery.refetch();
		scrollSmooth(listScrollRef.current, { top: 0, behavior: "smooth" });
	}, [articlesQuery]);

	const invalidateAll = useCallback(() => {
		queryClient.invalidateQueries({ queryKey: ["folders"] });
		queryClient.invalidateQueries({ queryKey: ["feeds"] });
		queryClient.invalidateQueries({ queryKey: ["articles"] });
		queryClient.invalidateQueries({ queryKey: ["feed-health"] });
		if (selectedArticleId) {
			queryClient.invalidateQueries({ queryKey: ["article", selectedArticleId] });
		}
	}, [queryClient, selectedArticleId]);

	// Helpers for optimistic cache updates across infinite article pages, detail, feeds, and folders
	const patchArticlesInCaches = useCallback(
		(updater: (article: ArticleSummary) => ArticleSummary) => {
			queryClient.setQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] }, (old) => {
				if (!old?.pages) return old;
				return {
					...old,
					pages: old.pages.map((page) => ({
						...page,
						articles: page.articles.map(updater),
					})),
				};
			});
		},
		[queryClient],
	);

	const adjustFeedAndFolderCounts = useCallback(
		(params: {
			feedId: string;
			unreadDelta?: number;
			starredDelta?: number;
			isHighScore?: boolean;
			isNewsletter?: boolean;
		}) => {
			const { feedId, unreadDelta = 0, starredDelta = 0, isHighScore = false, isNewsletter = false } = params;
			let targetFolderId: string | null = null;

			queryClient.setQueryData<FeedsCache>(["feeds"], (old) => {
				if (!old) return old;
				const nextFeeds = old.feeds.map((f) => {
					if (f.id !== feedId) return f;
					targetFolderId = f.folder_id;
					if (unreadDelta === 0) return f;
					return {
						...f,
						unread_count: Math.max(0, (f.unread_count ?? 0) + unreadDelta),
					};
				});
				return {
					feeds: nextFeeds,
					counts: {
						...old.counts,
						unread: Math.max(0, old.counts.unread + unreadDelta),
						starred: Math.max(0, old.counts.starred + starredDelta),
						high_score_unread: isHighScore
							? Math.max(0, old.counts.high_score_unread + unreadDelta)
							: old.counts.high_score_unread,
						newsletter_unread: isNewsletter
							? Math.max(0, old.counts.newsletter_unread + unreadDelta)
							: old.counts.newsletter_unread,
					},
				};
			});

			if (unreadDelta !== 0 && targetFolderId) {
				queryClient.setQueryData<FoldersCache>(["folders"], (old) => {
					if (!old) return old;
					return {
						folders: old.folders.map((folder) =>
							folder.id === targetFolderId
								? { ...folder, unread_count: Math.max(0, (folder.unread_count ?? 0) + unreadDelta) }
								: folder,
						),
					};
				});
			}
		},
		[queryClient],
	);

	const handleRefreshAll = useCallback(async () => {
		if (isRefreshingAllRef.current) {
			cancelRefreshAllRef.current = true;
			setRefreshProgress((prev) => (prev ? { ...prev, cancelling: true } : prev));
			return;
		}

		const feeds = feedsQuery.data?.feeds ?? [];
		const batches = buildRefreshFeedBatches(feeds, 8);
		const totalFeeds = batches.reduce((sum, b) => sum + b.length, 0);

		isRefreshingAllRef.current = true;
		cancelRefreshAllRef.current = false;

		if (totalFeeds === 0) {
			setRefreshProgress({ completed: 0, total: 1, inserted: 0 });
			try {
				const data = await api.refreshAllFeeds({ force: true, limit: 10 });
				const inserted = data.results.reduce((sum, r) => sum + r.insertedCount, 0);
				notify(`已刷新 ${data.results.length} 个订阅源，新增 ${inserted} 篇文章`);
				invalidateAll();
			} catch (err) {
				notify(err instanceof Error ? err.message : "刷新失败", "error");
			} finally {
				isRefreshingAllRef.current = false;
				setRefreshProgress(null);
			}
			return;
		}

		setRefreshProgress({ completed: 0, total: totalFeeds, inserted: 0 });
		let completed = 0;
		let insertedTotal = 0;
		let errorCount = 0;
		let cancelled = false;

		try {
			for (let idx = 0; idx < batches.length; idx++) {
				if (cancelRefreshAllRef.current) {
					cancelled = true;
					break;
				}
				const batch = batches[idx];
				try {
					const data = await api.refreshAllFeeds({ feedIds: batch });
					const batchInserted = data.results.reduce((sum, r) => sum + r.insertedCount, 0);
					const batchErrors = data.results.filter((r) => r.status === "error").length;
					completed += batch.length;
					insertedTotal += batchInserted;
					errorCount += batchErrors;
					setRefreshProgress({
						completed,
						total: totalFeeds,
						inserted: insertedTotal,
						cancelling: cancelRefreshAllRef.current,
					});

					if (batchInserted > 0 || (idx + 1) % 2 === 0) {
						queryClient.invalidateQueries({ queryKey: ["feeds"] });
						queryClient.invalidateQueries({ queryKey: ["folders"] });
					}
				} catch {
					completed += batch.length;
					errorCount += batch.length;
					setRefreshProgress({
						completed,
						total: totalFeeds,
						inserted: insertedTotal,
						cancelling: cancelRefreshAllRef.current,
					});
				}
			}

			invalidateAll();
			const errorSuffix = errorCount > 0 ? `（${errorCount} 个异常）` : "";
			if (cancelled) {
				notify(`已停止刷新：已完成 ${completed}/${totalFeeds} 个源，新增 ${insertedTotal} 篇文章${errorSuffix}`);
			} else {
				notify(`已刷新全部 ${completed} 个订阅源，新增 ${insertedTotal} 篇文章${errorSuffix}`);
			}
		} finally {
			isRefreshingAllRef.current = false;
			cancelRefreshAllRef.current = false;
			setRefreshProgress(null);
		}
	}, [feedsQuery.data?.feeds, invalidateAll, notify, queryClient]);

	const refreshSingleMutation = useMutation({
		mutationFn: (feedId: string) => api.refreshFeed(feedId),
		onSuccess: ({ result }) => {
			if (result.status === "error") notify(`刷新失败：${result.error}`, "error");
			else if (result.status === "not_modified") notify("暂无新文章 (304 Not Modified)");
			else notify(`刷新完成，新增 ${result.insertedCount} 篇文章`);
			invalidateAll();
		},
		onError: (err) => notify(err instanceof Error ? err.message : "刷新失败", "error"),
	});

	const resyncFeedMutation = useMutation({
		mutationFn: (feedId: string) =>
			api.refreshFeed(feedId, { force: true, overwriteExisting: true, skipFulltext: true }),
		onSuccess: ({ result }) => {
			setConfirmResyncFeedId(null);
			if (result.status === "error") {
				notify(`重拉 RSS 失败：${result.error}`, "error");
			} else {
				const updated = result.updatedCount ?? 0;
				notify(`重拉完成：恢复更新 ${updated} 篇、新增 ${result.insertedCount} 篇文章`);
			}
			invalidateAll();
		},
		onError: (err) => {
			setConfirmResyncFeedId(null);
			notify(err instanceof Error ? err.message : "重拉 RSS 失败", "error");
		},
	});

	const generateDigestMutation = useMutation({
		mutationFn: () => api.generateDigest(),
		onSuccess: () => {
			notify("今日简报已生成");
			queryClient.invalidateQueries({ queryKey: ["digests"] });
		},
		onError: (err) => notify(err instanceof Error ? err.message : "生成简报失败", "error"),
	});

	const handleSelectArticle = useCallback(
		async (article: ArticleSummary, options?: { rapid?: boolean }) => {
			const nextPath = buildRoutePath(selection, article.id);
			const currentState = getCurrentHistoryState();
			const isOpeningFromList = !selectedArticleId;
			const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;

			setInstantSwitch(Boolean(options?.rapid));

			if (isOpeningFromList) {
				savedListScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
				pushHistoryEntry({ __cfRss: true, layer: "article", inApp: true }, nextPath);
			} else if (selectedArticleId !== article.id) {
				replaceHistoryEntry(
					{
						__cfRss: true,
						layer: "article",
						...(currentState?.inApp ? { inApp: true as const } : {}),
					},
					nextPath,
				);
			}

			if (isUnreadFiltered) {
				const nextIndex = computeRetainedArticleIndex(articles, article.id, true);
				setRetainedArticle({
					scopeKey: listScopeKey,
					index: nextIndex,
					article: { ...article, is_read: true },
				});
			}

			if (isOpeningFromList && isMobileViewport) {
				runViewTransition(() => {
					setSelectedArticleId(article.id);
				}, "vt-forward");
			} else {
				setSelectedArticleId(article.id);
			}

			if (!article.is_read) {
				const nowSec = Math.floor(Date.now() / 1000);
				const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
				const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
				const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
				const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);

				// Optimistically update list, detail, and sidebar unread counts immediately
				patchArticlesInCaches((item) =>
					item.id === article.id ? { ...item, is_read: true, read_at: nowSec } : item,
				);
				queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
					old ? { article: { ...old.article, is_read: true, read_at: nowSec } } : old,
				);
				adjustFeedAndFolderCounts({
					feedId: article.feed_id,
					unreadDelta: -1,
					isHighScore: (article.ai_score ?? 0) >= 4,
					isNewsletter: article.feed_type === "newsletter",
				});

				try {
					await api.updateArticle(article.id, { is_read: true });
					queryClient.invalidateQueries({ queryKey: ["feeds"] });
					queryClient.invalidateQueries({ queryKey: ["folders"] });

					// Quietly load next page when remaining unread items run low
					if (isUnreadFiltered && articlesQuery.hasNextPage && !articlesQuery.isFetchingNextPage) {
						const remainingUnread = rawArticles.filter((a) => !a.is_read && a.id !== article.id).length;
						if (remainingUnread < 15) {
							void articlesQuery.fetchNextPage();
						}
					}
				} catch (err) {
					for (const [key, data] of articlesSnapshots) {
						queryClient.setQueryData(key, data);
					}
					queryClient.setQueryData(["article", article.id], detailSnapshot);
					queryClient.setQueryData(["feeds"], feedsSnapshot);
					queryClient.setQueryData(["folders"], foldersSnapshot);
					notify(err instanceof Error ? `标记已读失败：${err.message}` : "标记已读失败，已恢复状态", "error");
				}
			}
		},
		[
			selection,
			selectedArticleId,
			queryClient,
			isUnreadFiltered,
			articles,
			listScopeKey,
			articlesQuery,
			rawArticles,
			patchArticlesInCaches,
			adjustFeedAndFolderCounts,
			notify,
		],
	);

	const handleBackToList = useCallback(() => {
		const currentState = getCurrentHistoryState();
		const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;

		const performClose = () => {
			if (currentState?.layer === "article" && currentState.inApp) {
				window.history.back();
				return;
			}
			const listPath = buildRoutePath(selection, null);
			replaceHistoryEntry({ __cfRss: true, layer: "list" }, listPath);
			setSelectedArticleId(null);
		};

		if (isMobileViewport && !(currentState?.layer === "article" && currentState.inApp)) {
			runViewTransition(performClose, "vt-back");
		} else {
			performClose();
		}
	}, [selection]);

	const handleToggleRead = useCallback(
		async (article: ArticleSummary | ArticleDetail) => {
			const nextIsRead = !article.is_read;
			const nowSec = nextIsRead ? Math.floor(Date.now() / 1000) : null;
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
			const prevRetained = retainedArticle;

			if (isUnreadFiltered && selectedArticleId === article.id) {
				const idx = computeRetainedArticleIndex(articles, article.id, true);
				setRetainedArticle({
					scopeKey: listScopeKey,
					index: idx,
					article: { ...article, is_read: nextIsRead, read_at: nowSec },
				});
			}

			patchArticlesInCaches((item) =>
				item.id === article.id ? { ...item, is_read: nextIsRead, read_at: nowSec } : item,
			);
			queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
				old ? { article: { ...old.article, is_read: nextIsRead, read_at: nowSec } } : old,
			);
			adjustFeedAndFolderCounts({
				feedId: article.feed_id,
				unreadDelta: nextIsRead ? -1 : 1,
				isHighScore: (article.ai_score ?? 0) >= 4,
				isNewsletter: article.feed_type === "newsletter",
			});

			try {
				await api.updateArticle(article.id, { is_read: nextIsRead });
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["folders"] });
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["article", article.id], detailSnapshot);
				queryClient.setQueryData(["feeds"], feedsSnapshot);
				queryClient.setQueryData(["folders"], foldersSnapshot);
				setRetainedArticle(prevRetained);
				notify(err instanceof Error ? `切换已读状态失败：${err.message}` : "切换已读状态失败", "error");
			}
		},
		[
			queryClient,
			retainedArticle,
			isUnreadFiltered,
			selectedArticleId,
			articles,
			listScopeKey,
			patchArticlesInCaches,
			adjustFeedAndFolderCounts,
			notify,
		],
	);

	const handleToggleStar = useCallback(
		async (article: ArticleSummary | ArticleDetail) => {
			const nextStarred = !article.is_starred;
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);

			patchArticlesInCaches((item) => (item.id === article.id ? { ...item, is_starred: nextStarred } : item));
			queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
				old ? { article: { ...old.article, is_starred: nextStarred } } : old,
			);
			adjustFeedAndFolderCounts({
				feedId: article.feed_id,
				starredDelta: nextStarred ? 1 : -1,
			});
			notify(nextStarred ? "已加入星标收藏" : "已取消收藏");

			try {
				await api.updateArticle(article.id, { is_starred: nextStarred });
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				if (selection.kind === "view" && selection.view === "starred") {
					queryClient.invalidateQueries({ queryKey: ["articles"] });
				}
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["article", article.id], detailSnapshot);
				queryClient.setQueryData(["feeds"], feedsSnapshot);
				notify(err instanceof Error ? `收藏操作失败：${err.message}` : "收藏操作失败，已恢复状态", "error");
			}
		},
		[queryClient, patchArticlesInCaches, adjustFeedAndFolderCounts, notify, selection],
	);

	const handleToggleDislike = useCallback(
		async (article: ArticleSummary | ArticleDetail) => {
			const nextDisliked = !article.is_disliked;
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const prevRetained = retainedArticle;

			patchArticlesInCaches((item) => (item.id === article.id ? { ...item, is_disliked: nextDisliked } : item));
			queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
				old ? { article: { ...old.article, is_disliked: nextDisliked } } : old,
			);
			if (nextDisliked && selectedArticleId === article.id) {
				setRetainedArticle(null);
			}
			notify(nextDisliked ? "已标记不感兴趣，将用于优化你的兴趣画像" : "已取消不感兴趣标记");

			try {
				await api.updateArticle(article.id, { is_disliked: nextDisliked });
				invalidateAll();
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["article", article.id], detailSnapshot);
				setRetainedArticle(prevRetained);
				notify(err instanceof Error ? `反馈操作失败：${err.message}` : "反馈操作失败，已恢复状态", "error");
			}
		},
		[queryClient, retainedArticle, selectedArticleId, patchArticlesInCaches, notify, invalidateAll],
	);

	const listTitle = useMemo(() => {
		if (selection.kind === "feed") {
			const live = feedsQuery.data?.feeds.find((f) => f.id === selection.feedId);
			return live?.title || selection.name || "订阅源";
		}
		if (selection.kind === "folder") {
			const live = foldersQuery.data?.folders.find((f) => f.id === selection.folderId);
			return live?.name || selection.name || "文件夹";
		}
		const map: Record<string, string> = {
			unread: "全部未读",
			all: "全部文章",
			"high-score": "AI 精选 (4★+)",
			starred: "星标收藏",
			newsletters: "Newsletters",
			digest: "每日简报",
			health: "信噪比体检",
		};
		return map[selection.view] || "全部文章";
	}, [selection, feedsQuery.data?.feeds, foldersQuery.data?.folders]);

	const commitPendingMarkAllRead = useCallback(async () => {
		const pending = pendingMarkAllReadRef.current;
		if (!pending) return;
		pendingMarkAllReadRef.current = null;

		try {
			await api.markAllRead(pending.payload);
			invalidateAll();
		} catch (err) {
			for (const [key, data] of pending.articlesSnapshots) {
				queryClient.setQueryData(key, data);
			}
			queryClient.setQueryData(["feeds"], pending.feedsSnapshot);
			queryClient.setQueryData(["folders"], pending.foldersSnapshot);
			setRetainedArticle(pending.retainedSnapshot);
			notify(err instanceof Error ? `全部标为已读失败：${err.message}` : "全部标为已读失败，已恢复状态", "error");
		}
	}, [invalidateAll, queryClient, notify]);

	// Flush pending mark-all-read on unmount/pagehide so committed intent isn't silently dropped
	useEffect(() => {
		const onPageHide = () => {
			const pending = pendingMarkAllReadRef.current;
			if (!pending) return;
			pendingMarkAllReadRef.current = null;
			void fetch("/api/articles/mark-all-read", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(pending.payload),
				keepalive: true,
			});
		};
		window.addEventListener("pagehide", onPageHide);
		return () => window.removeEventListener("pagehide", onPageHide);
	}, []);

	const handleMarkAllRead = useCallback(() => {
		if (articles.length === 0) return;

		// Commit any prior pending mark-all-read immediately before starting a new one
		if (pendingMarkAllReadRef.current) {
			void commitPendingMarkAllRead();
		}

		const payload = {
			feedId: selection.kind === "feed" ? selection.feedId : undefined,
			folderId: selection.kind === "folder" ? selection.folderId : undefined,
			view: selection.kind === "view" ? selection.view : undefined,
		};

		const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
		const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
		const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
		const retainedSnapshot = retainedArticle;
		const nowSec = Math.floor(Date.now() / 1000);

		// Optimistically mark matching articles in current view as read
		setRetainedArticle(null);
		const currentKey = ["articles", selection, trimmedDebouncedSearch, unreadOnly];
		queryClient.setQueryData<ArticlesInfiniteData>(currentKey, (old) => {
			if (!old?.pages) return old;
			return {
				...old,
				pages: old.pages.map((page) => ({
					...page,
					articles: page.articles.map((item) => (item.is_read ? item : { ...item, is_read: true, read_at: nowSec })),
				})),
			};
		});

		// Optimistically update sidebar counts for the affected scope
		if (selection.kind === "feed") {
			const targetFeed = feedsSnapshot?.feeds.find((f) => f.id === selection.feedId);
			const unreadDrop = targetFeed?.unread_count ?? 0;
			if (unreadDrop > 0) {
				adjustFeedAndFolderCounts({
					feedId: selection.feedId,
					unreadDelta: -unreadDrop,
					isNewsletter: targetFeed?.type === "newsletter",
				});
			}
		} else if (selection.kind === "folder") {
			const targetFeeds = (feedsSnapshot?.feeds ?? []).filter((f) => f.folder_id === selection.folderId);
			let totalDrop = 0;
			let newsletterDrop = 0;
			for (const fd of targetFeeds) {
				const u = fd.unread_count ?? 0;
				totalDrop += u;
				if (fd.type === "newsletter") newsletterDrop += u;
			}
			queryClient.setQueryData<FeedsCache>(["feeds"], (old) => {
				if (!old) return old;
				return {
					feeds: old.feeds.map((f) => (f.folder_id === selection.folderId ? { ...f, unread_count: 0 } : f)),
					counts: {
						...old.counts,
						unread: Math.max(0, old.counts.unread - totalDrop),
						newsletter_unread: Math.max(0, old.counts.newsletter_unread - newsletterDrop),
					},
				};
			});
			queryClient.setQueryData<FoldersCache>(["folders"], (old) => {
				if (!old) return old;
				return {
					folders: old.folders.map((folder) =>
						folder.id === selection.folderId ? { ...folder, unread_count: 0 } : folder,
					),
				};
			});
		} else if (selection.kind === "view" && (selection.view === "unread" || selection.view === "all")) {
			queryClient.setQueryData<FeedsCache>(["feeds"], (old) => {
				if (!old) return old;
				return {
					feeds: old.feeds.map((f) => ({ ...f, unread_count: 0 })),
					counts: {
						...old.counts,
						unread: 0,
						high_score_unread: 0,
						newsletter_unread: 0,
					},
				};
			});
			queryClient.setQueryData<FoldersCache>(["folders"], (old) => {
				if (!old) return old;
				return {
					folders: old.folders.map((folder) => ({ ...folder, unread_count: 0 })),
				};
			});
		} else if (selection.kind === "view" && selection.view === "high-score") {
			queryClient.setQueryData<FeedsCache>(["feeds"], (old) => {
				if (!old) return old;
				return {
					...old,
					counts: {
						...old.counts,
						unread: Math.max(0, old.counts.unread - old.counts.high_score_unread),
						high_score_unread: 0,
					},
				};
			});
		} else if (selection.kind === "view" && selection.view === "newsletters") {
			queryClient.setQueryData<FeedsCache>(["feeds"], (old) => {
				if (!old) return old;
				return {
					feeds: old.feeds.map((f) => (f.type === "newsletter" ? { ...f, unread_count: 0 } : f)),
					counts: {
						...old.counts,
						unread: Math.max(0, old.counts.unread - old.counts.newsletter_unread),
						newsletter_unread: 0,
					},
				};
			});
		}

		pendingMarkAllReadRef.current = {
			payload,
			articlesSnapshots,
			feedsSnapshot,
			foldersSnapshot,
			retainedSnapshot,
		};

		// Commit is bound directly to the Toast's dismissal/expiry lifecycle so hover/focus pauses commit in lockstep
		notify(`已将「${listTitle}」标为已读`, "info", {
			durationMs: 5000,
			onDismiss: () => {
				void commitPendingMarkAllRead();
			},
			action: {
				label: "撤销",
				onClick: () => {
					const currentPending = pendingMarkAllReadRef.current;
					if (!currentPending) return;
					pendingMarkAllReadRef.current = null;
					for (const [key, data] of currentPending.articlesSnapshots) {
						queryClient.setQueryData(key, data);
					}
					queryClient.setQueryData(["feeds"], currentPending.feedsSnapshot);
					queryClient.setQueryData(["folders"], currentPending.foldersSnapshot);
					setRetainedArticle(currentPending.retainedSnapshot);
					notify("已撤销全部标为已读");
				},
			},
		});
	}, [
		articles.length,
		commitPendingMarkAllRead,
		selection,
		queryClient,
		retainedArticle,
		trimmedDebouncedSearch,
		unreadOnly,
		adjustFeedAndFolderCounts,
		listTitle,
		notify,
	]);

	// Desktop list pane drag-resize handler
	const handleStartResizeList = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
		e.preventDefault();
		const startX = e.clientX;
		const startWidth = listPaneRef.current?.getBoundingClientRect().width ?? 360;
		setIsResizingList(true);

		const onPointerMove = (moveEvent: PointerEvent) => {
			const maxAllowed = Math.min(
				MAX_LIST_WIDTH,
				Math.max(MIN_LIST_WIDTH, window.innerWidth - MIN_READER_WIDTH - (sidebarCollapsed ? 0 : 256)),
			);
			const next = Math.round(Math.min(maxAllowed, Math.max(MIN_LIST_WIDTH, startWidth + (moveEvent.clientX - startX))));
			setListWidth(next);
		};

		const onPointerUp = () => {
			setIsResizingList(false);
			window.removeEventListener("pointermove", onPointerMove);
			window.removeEventListener("pointerup", onPointerUp);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		};

		document.body.style.cursor = "col-resize";
		document.body.style.userSelect = "none";
		window.addEventListener("pointermove", onPointerMove);
		window.addEventListener("pointerup", onPointerUp);
	}, [sidebarCollapsed]);

	// Open an article directly from DigestView (in-app navigation)
	const handleOpenDigestArticle = useCallback(
		(articleId: string) => {
			const targetSelection: NavSelection = { kind: "view", view: "all" };
			const nextPath = buildRoutePath(targetSelection, articleId);
			setSelection(targetSelection);
			setUnreadOnly(true);
			setRetainedArticle(null);
			setInstantSwitch(false);
			pushHistoryEntry({ __cfRss: true, layer: "article", inApp: true }, nextPath);
			if (typeof window !== "undefined" && window.innerWidth < 768) {
				runViewTransition(() => setSelectedArticleId(articleId), "vt-forward");
			} else {
				setSelectedArticleId(articleId);
			}
		},
		[],
	);

	// Global keyboard triage shortcuts & rapid-switch rhythm gate
	useEffect(() => {
		const hasModalOpen =
			showAddFeed ||
			showCreateFolder ||
			Boolean(editingFeed) ||
			Boolean(editingFolder) ||
			showOpml ||
			showSettings ||
			showShortcuts ||
			Boolean(confirmResyncFeedId);

		const onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;

			// Allow Escape inside the search box to clear search / exit focus cleanly
			if (target === searchInputRef.current && e.key === "Escape") {
				e.preventDefault();
				if (searchInput) {
					handleClearSearch();
				} else {
					searchInputRef.current?.blur();
				}
				return;
			}

			// Allow Escape to close mobile drawer
			if (mobileDrawerOpen && e.key === "Escape") {
				e.preventDefault();
				closeOverlay();
				return;
			}

			if (mobileDrawerOpen || hasModalOpen) return;
			if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (getCurrentHistoryState()?.layer === "overlay") return;

			if (e.key === "?") {
				e.preventDefault();
				openOverlay("shortcuts");
				return;
			}

			if (e.key === "[") {
				e.preventDefault();
				setSidebarCollapsed((v) => !v);
				return;
			}

			if (e.key === "/") {
				e.preventDefault();
				searchInputRef.current?.focus();
				return;
			}

			if (e.key === "Escape") {
				if (searchInput) {
					e.preventDefault();
					handleClearSearch();
					return;
				}
				if (selectedArticleId && typeof window !== "undefined" && window.innerWidth < 768) {
					e.preventDefault();
					handleBackToList();
				}
				return;
			}

			if (e.key === "r" && !e.shiftKey) {
				e.preventDefault();
				if (selection.kind === "feed") {
					refreshSingleMutation.mutate(selection.feedId);
				} else {
					void handleRefreshAll();
				}
				return;
			}

			if (isFullWidthView) return;

			if (e.key === "u" && !e.shiftKey && !isUnreadView) {
				e.preventDefault();
				setUnreadOnly((v) => !v);
				return;
			}

			if (e.shiftKey && (e.key === "A" || e.key === "a")) {
				if (articles.length > 0) {
					e.preventDefault();
					handleMarkAllRead();
				}
				return;
			}

			if (articles.length === 0) return;

			const idx = articles.findIndex((a) => a.id === selectedArticleId);
			const activeArticle: ArticleSummary | ArticleDetail | null =
				(idx >= 0 ? articles[idx] : null) ?? articleDetailQuery.data?.article ?? null;

			if (e.key === "j" && !e.shiftKey) {
				e.preventDefault();
				const now = performance.now();
				const isRapid = e.repeat || now - lastKeyboardNavRef.current < 250;
				lastKeyboardNavRef.current = now;
				const next = articles[Math.min(articles.length - 1, idx + 1)];
				if (next) void handleSelectArticle(next, { rapid: isRapid });
			} else if (e.key === "k" && !e.shiftKey) {
				e.preventDefault();
				const now = performance.now();
				const isRapid = e.repeat || now - lastKeyboardNavRef.current < 250;
				lastKeyboardNavRef.current = now;
				const prev = articles[Math.max(0, idx <= 0 ? 0 : idx - 1)];
				if (prev) void handleSelectArticle(prev, { rapid: isRapid });
			} else if (e.key === "m" && !e.shiftKey && activeArticle) {
				e.preventDefault();
				void handleToggleRead(activeArticle);
			} else if (e.key === "s" && !e.shiftKey && activeArticle) {
				e.preventDefault();
				void handleToggleStar(activeArticle);
			} else if (e.key === "x" && !e.shiftKey && activeArticle) {
				e.preventDefault();
				void handleToggleDislike(activeArticle);
			} else if (e.key === "o" && !e.shiftKey && activeArticle?.url) {
				e.preventDefault();
				window.open(activeArticle.url, "_blank", "noopener,noreferrer");
			}
		};

		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		isFullWidthView,
		isUnreadView,
		articles,
		selectedArticleId,
		articleDetailQuery.data,
		selection,
		searchInput,
		handleClearSearch,
		handleBackToList,
		handleSelectArticle,
		handleToggleRead,
		handleToggleStar,
		handleToggleDislike,
		handleMarkAllRead,
		handleRefreshAll,
		refreshSingleMutation,
		openOverlay,
		closeOverlay,
		mobileDrawerOpen,
		showAddFeed,
		showCreateFolder,
		editingFeed,
		editingFolder,
		showOpml,
		showSettings,
		showShortcuts,
		confirmResyncFeedId,
	]);

	useEffect(() => {
		const activeArticle = articleDetailQuery.data?.article;
		if (selectedArticleId && activeArticle) {
			document.title = `${activeArticle.title_zh || activeArticle.title} · cf-rss`;
		} else {
			document.title = `${listTitle} · cf-rss`;
		}
	}, [selectedArticleId, articleDetailQuery.data?.article, listTitle]);

	const counts = feedsQuery.data?.counts ?? {
		total: 0,
		unread: 0,
		starred: 0,
		high_score_unread: 0,
		newsletter_unread: 0,
	};

	const drawerPresence = usePresence(mobileDrawerOpen, 220);

	const handleCreateFolder = useCallback(
		async (name: string) => {
			await api.createFolder(name);
			notify(`已创建分组「${name}」`);
			queryClient.invalidateQueries({ queryKey: ["folders"] });
		},
		[notify, queryClient],
	);

	const renderSidebar = (isMobileDrawer: boolean) => (
		<Sidebar
			folders={foldersQuery.data?.folders ?? []}
			feeds={feedsQuery.data?.feeds ?? []}
			counts={counts}
			selection={selection}
			activeArticleFeedId={activeArticleFeedId}
			isLoading={feedsQuery.isLoading || foldersQuery.isLoading}
			instantSwitch={instantSwitch}
			onSelect={navigateToSelection}
			onOpenAddFeed={() => openOverlay("add-feed")}
			onOpenCreateFolder={() => openOverlay("create-folder")}
			onOpenOpml={() => openOverlay("opml")}
			onOpenSettings={handleOpenSettings}
			onOpenShortcuts={() => openOverlay("shortcuts")}
			onCollapseSidebar={isMobileDrawer ? undefined : () => setSidebarCollapsed(true)}
			onEditFeed={(feed) => openOverlay("edit-feed", { feed })}
			onEditFolder={(folder) => openOverlay("edit-folder", { folder })}
			onRefreshAll={handleRefreshAll}
			isRefreshingAll={refreshProgress !== null}
			refreshProgress={refreshProgress}
			darkMode={darkMode}
			onToggleDarkMode={() => setDarkMode((v) => !v)}
		/>
	);

	const activeToast = toast ?? lastToastRef.current;
	const articlesError = articlesQuery.isError
		? articlesQuery.error instanceof Error
			? articlesQuery.error.message
			: "请检查网络或服务状态后重试"
		: null;

	return (
		<div className="flex h-full w-full overflow-hidden">
			{/* Desktop Sidebar (collapsible) */}
			{!sidebarCollapsed && <div className="hidden h-full md:block">{renderSidebar(false)}</div>}
			{sidebarCollapsed && isFullWidthView && (
				<div className="hidden h-full shrink-0 flex-col items-center border-r border-stone-200/80 bg-stone-100/80 pt-3 md:flex md:w-12 dark:border-stone-800/80 dark:bg-stone-900/90">
					<button
						type="button"
						onClick={() => setSidebarCollapsed(false)}
						title="展开侧边栏 ([)"
						aria-label="展开侧边栏"
						className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/80 hover:text-stone-900 active:scale-[0.97] dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						<PanelLeftOpen className="h-4 w-4" />
					</button>
				</div>
			)}

			{/* Mobile Drawer Sidebar with smooth slide presence + swipe-left to close */}
			{drawerPresence.mounted && (
				<div className="fixed inset-0 z-40 flex md:hidden">
					<div
						onTouchStart={(e) => {
							const touch = e.touches[0];
							if (touch) drawerTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
						}}
						onTouchEnd={(e) => {
							const start = drawerTouchStartRef.current;
							drawerTouchStartRef.current = null;
							const touch = e.changedTouches[0];
							if (!start || !touch) return;
							const dx = touch.clientX - start.x;
							const dy = Math.abs(touch.clientY - start.y);
							if (dx < -56 && dy < 48) {
								closeOverlay();
							}
						}}
						className={`relative z-10 h-full shadow-2xl ${
							drawerPresence.state === "exiting" ? "anim-drawer-exit" : "anim-drawer-enter"
						}`}
					>
						{renderSidebar(true)}
					</div>
					<div
						className={`flex-1 bg-black/45 backdrop-blur-[1px] ${
							drawerPresence.state === "exiting" ? "anim-backdrop-exit" : "anim-backdrop-enter"
						}`}
						onClick={closeOverlay}
					/>
				</div>
			)}

			{/* Main Content Area */}
			{isDigestMode ? (
				<DigestView
					digests={digestsQuery.data?.digests ?? []}
					isLoading={digestsQuery.isLoading}
					isGenerating={generateDigestMutation.isPending}
					onGenerate={() => generateDigestMutation.mutate()}
					onOpenMobileMenu={() => openOverlay("drawer")}
					onOpenArticle={handleOpenDigestArticle}
				/>
			) : isHealthMode ? (
				<FeedHealthView
					report={feedHealthQuery.data}
					days={healthDays}
					onChangeDays={setHealthDays}
					isLoading={feedHealthQuery.isLoading}
					isFetching={feedHealthQuery.isFetching}
					onRefresh={() => feedHealthQuery.refetch()}
					onFeedMutated={() => {
						invalidateAll();
						queryClient.invalidateQueries({ queryKey: ["settings"] });
					}}
					onOpenFeed={(feedId, name) => navigateToSelection({ kind: "feed", feedId, name })}
					onOpenSettings={handleOpenSettings}
					onOpenMobileMenu={() => openOverlay("drawer")}
					onNotify={notify}
				/>
			) : (
				<div className="flex min-w-0 flex-1 overflow-hidden">
					{/* Article List: hidden on mobile when an article is open */}
					<div
						ref={listPaneRef}
						className={`${selectedArticleId ? "hidden md:flex" : "flex"} h-full w-full shrink-0 md:w-auto`}
					>
						<ArticleList
							title={listTitle}
							articles={articles}
							selectedId={selectedArticleId}
							onSelect={(article) => void handleSelectArticle(article)}
							isLoading={articlesQuery.isLoading}
							isFetching={articlesQuery.isFetching}
							error={articlesError}
							onRetry={() => void articlesQuery.refetch()}
							searchQuery={searchInput}
							onSearchChange={handleSearchChange}
							onClearSearch={handleClearSearch}
							onSearchCompositionStart={handleSearchCompositionStart}
							onSearchCompositionEnd={handleSearchCompositionEnd}
							searchInputRef={searchInputRef}
							scrollContainerRef={listScrollRef}
							isUnreadView={isUnreadView}
							unreadOnly={unreadOnly}
							onToggleUnreadOnly={() => setUnreadOnly((v) => !v)}
							onMarkAllRead={handleMarkAllRead}
							onRefreshCurrent={
								selection.kind === "feed" ? () => refreshSingleMutation.mutate(selection.feedId) : undefined
							}
							isRefreshing={refreshSingleMutation.isPending}
							onResyncCurrent={
								selection.kind === "feed" &&
								feedsQuery.data?.feeds.find((f) => f.id === selection.feedId)?.type !== "newsletter"
									? () => setConfirmResyncFeedId(selection.feedId)
									: undefined
							}
							isResyncing={resyncFeedMutation.isPending}
							newArticlesCount={newArticlesCount}
							isLoadingNewArticles={articlesQuery.isFetching}
							onLoadNewArticles={handleLoadNewArticles}
							hasMore={Boolean(articlesQuery.hasNextPage)}
							isLoadingMore={articlesQuery.isFetchingNextPage}
							onLoadMore={() => {
								if (articlesQuery.hasNextPage && !articlesQuery.isFetchingNextPage) {
									void articlesQuery.fetchNextPage();
								}
							}}
							onQuickToggleRead={(article) => void handleToggleRead(article)}
							onQuickToggleStar={(article) => void handleToggleStar(article)}
							onOpenAddFeed={() => openOverlay("add-feed")}
							onOpenMobileMenu={() => openOverlay("drawer")}
							sidebarCollapsed={sidebarCollapsed}
							onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
							width={listWidth}
							instantSwitch={instantSwitch}
						/>
					</div>

					{/* Desktop Draggable Column Divider */}
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label="拖拽调整文章列表宽度（双击恢复默认）"
						title="拖拽调整列表宽度，双击恢复默认"
						onPointerDown={handleStartResizeList}
						onDoubleClick={() => setListWidth(undefined)}
						className={`group relative z-10 -ml-px hidden w-1.5 shrink-0 cursor-col-resize select-none transition-colors md:block ${
							isResizingList ? "bg-orange-500/40" : "hover:bg-orange-400/35"
						}`}
					/>

					{/* Article Reader (supports mobile left-edge swipe right to return to list) */}
					<div
						onTouchStart={(e) => {
							const touch = e.touches[0];
							if (touch && touch.clientX <= 28) {
								readerTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
							} else {
								readerTouchStartRef.current = null;
							}
						}}
						onTouchEnd={(e) => {
							const start = readerTouchStartRef.current;
							readerTouchStartRef.current = null;
							if (!start || !selectedArticleId) return;
							if (typeof window !== "undefined" && window.innerWidth >= 768) return;
							const touch = e.changedTouches[0];
							if (!touch) return;
							const dx = touch.clientX - start.x;
							const dy = Math.abs(touch.clientY - start.y);
							if (dx >= 64 && dy < 48) {
								handleBackToList();
							}
						}}
						className={`${selectedArticleId ? "flex" : "hidden md:flex"} min-w-0 flex-1 overflow-hidden`}
					>
						{(() => {
							const currentIndex = articles.findIndex((a) => a.id === selectedArticleId);
							const hasPrev = currentIndex > 0;
							const hasNext = currentIndex >= 0 && currentIndex < articles.length - 1;
							const prevItem = hasPrev ? articles[currentIndex - 1] : null;
							const nextItem = hasNext ? articles[currentIndex + 1] : null;
							const articleError =
								selectedArticleId && articleDetailQuery.isError
									? articleDetailQuery.error instanceof Error
										? articleDetailQuery.error.message
										: "文章加载失败或已不存在"
									: null;
							return (
								<ArticleReader
									article={articleDetailQuery.data?.article ?? null}
									isLoading={articleDetailQuery.isLoading && Boolean(selectedArticleId)}
									error={articleError}
									instantSwitch={instantSwitch}
									prevArticle={
										prevItem ? { id: prevItem.id, title: prevItem.title_zh || prevItem.title } : null
									}
									nextArticle={
										nextItem
											? {
													id: nextItem.id,
													title: nextItem.title_zh || nextItem.title,
													feed_title: nextItem.feed_title,
												}
											: null
									}
									onSelectArticle={(id) => {
										const found = articles.find((a) => a.id === id);
										if (found) void handleSelectArticle(found);
									}}
									onMarkReadAndNext={() => {
										const current = articles[currentIndex];
										if (current && !current.is_read) {
											void handleToggleRead(current);
										}
										if (nextItem) {
											void handleSelectArticle(nextItem);
										} else {
											notify("已经是当前列表最后一篇");
										}
									}}
									onSearchTag={(tag) => {
										setSearchInput(tag);
										setDebouncedSearch(tag);
										if (typeof window !== "undefined" && window.innerWidth < 768 && selectedArticleId) {
											handleBackToList();
										}
									}}
									sidebarCollapsed={sidebarCollapsed}
									onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
									onBack={handleBackToList}
									hasPrev={hasPrev}
									hasNext={hasNext}
									onPrev={() => prevItem && void handleSelectArticle(prevItem)}
									onNext={() => nextItem && void handleSelectArticle(nextItem)}
									onToggleRead={handleToggleRead}
									onToggleStar={handleToggleStar}
									onToggleDislike={handleToggleDislike}
									onArticleUpdated={invalidateAll}
									onNotify={notify}
								/>
							);
						})()}
					</div>
				</div>
			)}

			{/* Modals */}
			{showAddFeed && (
				<AddFeedModal
					folders={foldersQuery.data?.folders ?? []}
					onClose={closeOverlay}
					onCreated={invalidateAll}
					onNotify={notify}
				/>
			)}
			<CreateFolderModal
				open={showCreateFolder}
				onClose={closeOverlay}
				onCreated={handleCreateFolder}
			/>
			{editingFeed && (
				<EditFeedModal
					feed={editingFeed}
					folders={foldersQuery.data?.folders ?? []}
					onClose={closeOverlay}
					onUpdated={invalidateAll}
					onNotify={notify}
				/>
			)}
			{editingFolder && (
				<FolderPolicyModal
					folder={editingFolder}
					feeds={(feedsQuery.data?.feeds ?? []).filter((f) => f.folder_id === editingFolder.id)}
					onClose={closeOverlay}
					onUpdated={invalidateAll}
					onNotify={notify}
				/>
			)}
			{showOpml && <OpmlModal onClose={closeOverlay} onImported={invalidateAll} onNotify={notify} />}
			{showSettings && settingsQuery.data && (
				<SettingsModal
					settings={settingsQuery.data.settings}
					dailyAiUsage={settingsQuery.data.dailyAiUsage}
					capabilities={settingsQuery.data.capabilities}
					folders={foldersQuery.data?.folders ?? []}
					feeds={feedsQuery.data?.feeds ?? []}
					onClose={closeOverlay}
					onSaved={() => {
						queryClient.invalidateQueries({ queryKey: ["settings"] });
						invalidateAll();
					}}
					onNewsletterSimulated={() => {
						invalidateAll();
						navigateToSelection({ kind: "view", view: "newsletters" });
					}}
					onNotify={notify}
				/>
			)}
			<ShortcutsModal open={showShortcuts} onClose={closeOverlay} />
			<ConfirmDialog
				open={Boolean(confirmResyncFeedId)}
				title="重拉并恢复 RSS 原文？"
				description="将跳过缓存重新拉取 RSS，并用 RSS 原生正文覆盖当前在列文章（保留已读与收藏状态）。"
				confirmLabel="开始重拉"
				busy={resyncFeedMutation.isPending}
				onConfirm={() => {
					if (confirmResyncFeedId) {
						resyncFeedMutation.mutate(confirmResyncFeedId);
					}
				}}
				onCancel={() => setConfirmResyncFeedId(null)}
			/>

			{/* Enhanced Toast Banner with presence animation, hover pause, action button, and close button */}
			{toastPresence.mounted && activeToast && (
				<div
					role={activeToast.tone === "error" ? "alert" : "status"}
					aria-live="polite"
					onMouseEnter={pauseToastTimer}
					onMouseLeave={resumeToastTimer}
					onFocus={pauseToastTimer}
					onBlur={resumeToastTimer}
					className={`fixed right-4 bottom-20 left-4 z-50 flex items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-xs font-medium text-white shadow-lg ring-1 ring-black/10 sm:right-6 sm:bottom-6 sm:left-auto sm:max-w-md ${
						toastPresence.state === "exiting" ? "anim-toast-exit" : "anim-toast-enter"
					} ${activeToast.tone === "error" ? "bg-red-600" : "bg-stone-900 dark:bg-stone-800 dark:ring-white/10"}`}
				>
					<span className="min-w-0 flex-1 leading-snug">{activeToast.msg}</span>
					<div className="flex shrink-0 items-center gap-1.5">
						{activeToast.action && (
							<button
								type="button"
								onClick={() => {
									const act = activeToast.action;
									dismissToast(false);
									act?.onClick();
								}}
								className="rounded-lg bg-white/15 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-white/25 active:scale-[0.97]"
							>
								{activeToast.action.label}
							</button>
						)}
						<button
							type="button"
							onClick={() => dismissToast(true)}
							aria-label="关闭提示"
							className="flex h-6 w-6 items-center justify-center rounded-md text-white/70 transition hover:bg-white/15 hover:text-white"
						>
							<X className="h-3.5 w-3.5" />
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
