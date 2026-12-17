import {
	type InfiniteData,
	keepPreviousData,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { ArrowLeft, PanelLeftOpen, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
	ArticleDetail,
	ArticleReadSource,
	ArticleSortMode,
	ArticleSummarizeMode,
	ArticleSummary,
	DigestArticleContext,
	DigestDetail,
	DigestGenerateOptions,
	DigestHydratedArticle,
	DigestRecord,
	Feed,
	Folder,
	ReaderPreferences,
} from "../shared/types";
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
import { articleTelemetry } from "./lib/telemetry";
import {
	loadReaderPreferences,
	parseCloudReaderPreferences,
	sanitizeReaderPreferences,
	saveReaderPreferences,
} from "./lib/reader-dom";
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

type ArticlesPage = {
	articles: ArticleSummary[];
	has_more: boolean;
	synced_at: number;
	hidden_duplicate_count?: number;
};
type ArticlesInfiniteData = InfiniteData<ArticlesPage, number>;
type FeedsCache = { feeds: Feed[]; counts: FeedCounts };
type FoldersCache = { folders: Folder[] };
type ArticleDetailCache = { article: ArticleDetail };
type DigestsCache = { digests: DigestRecord[] };
type SettingsCache = Awaited<ReturnType<typeof api.getSettings>>;

function isHighScoreArticle(article: { ai_score: number | null; is_boosted?: boolean }): boolean {
	return Boolean(article.is_boosted || (article.ai_score !== null && article.ai_score >= 4));
}

interface ToastAction {
	label: string;
	onClick: () => void;
}

interface ToastItem {
	id: number;
	msg: string;
	tone: "info" | "warning" | "error";
	action?: ToastAction;
	onDismiss?: () => void;
	durationMs: number;
}

interface PendingMarkAllRead {
	payload: {
		feedId?: string;
		folderId?: string;
		view?: string;
		articleIds?: string[];
		readSource?: "catchup" | "mark_all";
	};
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
const READER_PREFS_SYNC_DEBOUNCE_MS = 800;
const READER_PREFS_EVENT = "cf-rss-reader-prefs-changed";
const READER_PREFS_STORAGE_KEY = "cf-rss-reader-prefs";
const LIST_DENSITY_STORAGE_KEY = "cf-rss-list-density";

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
	const [includeDuplicates, setIncludeDuplicates] = useState(false);
	const [sortMode, setSortMode] = useState<ArticleSortMode>("latest");
	const [readSourceFilter, setReadSourceFilter] = useState<"auto_decay" | null>(null);
	const [windowDays, setWindowDays] = useState<3 | 7 | null>(null);
	const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadInitialSidebarCollapsed);
	const [focusMode, setFocusMode] = useState(false);
	const [activeDigestContext, setActiveDigestContext] = useState<DigestArticleContext | null>(null);
	const [readerPrefs, setReaderPrefs] = useState<ReaderPreferences>(() => loadReaderPreferences());
	const readerPrefsRef = useRef<ReaderPreferences>(readerPrefs);
	readerPrefsRef.current = readerPrefs;
	const readerPrefsJsonRef = useRef<string>(JSON.stringify(readerPrefs));
	const lastCloudPrefsRawRef = useRef<string | undefined>(undefined);
	const pendingCloudSyncJsonRef = useRef<string | null>(null);
	const prefsSyncTimerRef = useRef<number | null>(null);
	const applyingFromCloudRef = useRef(false);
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
		return articleTelemetry.startLifecycleListeners();
	}, []);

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
			tone: "info" | "warning" | "error" = "info",
			options?: { action?: ToastAction; durationMs?: number; onDismiss?: () => void },
		) => {
			const prev = toastRef.current;
			const id = ++toastSeqRef.current;
			const durationMs =
				options?.durationMs ?? (options?.action ? 5000 : tone === "error" || tone === "warning" ? 4500 : 3500);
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
			if (prefsSyncTimerRef.current !== null) {
				window.clearTimeout(prefsSyncTimerRef.current);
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
		staleTime: 60_000,
		refetchOnWindowFocus: true,
		refetchInterval: 5 * 60_000,
		refetchIntervalInBackground: false,
	});
	const feedsQuery = useQuery({
		queryKey: ["feeds"],
		queryFn: api.getFeeds,
		staleTime: 60_000,
		refetchOnWindowFocus: true,
		refetchInterval: 5 * 60_000,
		refetchIntervalInBackground: false,
	});
	const settingsQuery = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });

	const scheduleCloudPrefsSync = useCallback(
		(nextJson: string) => {
			if (prefsSyncTimerRef.current !== null) {
				window.clearTimeout(prefsSyncTimerRef.current);
				prefsSyncTimerRef.current = null;
			}
			if (nextJson === lastCloudPrefsRawRef.current) {
				pendingCloudSyncJsonRef.current = null;
				return;
			}
			pendingCloudSyncJsonRef.current = nextJson;
			prefsSyncTimerRef.current = window.setTimeout(() => {
				prefsSyncTimerRef.current = null;
				void api
					.updateSettings({ reader_prefs: nextJson })
					.then((res) => {
						const persisted = res.settings.reader_prefs ?? nextJson;
						lastCloudPrefsRawRef.current = persisted;
						queryClient.setQueryData<SettingsCache>(["settings"], (old) =>
							old ? { ...old, settings: { ...old.settings, reader_prefs: persisted } } : old,
						);
					})
					.catch(() => {
						// Preferences remain safely persisted in localStorage; avoid noisy toast spam
					})
					.finally(() => {
						if (pendingCloudSyncJsonRef.current === nextJson) {
							pendingCloudSyncJsonRef.current = null;
						}
					});
			}, READER_PREFS_SYNC_DEBOUNCE_MS);
		},
		[queryClient],
	);

	const handleReaderPrefsChange = useCallback(
		(next: ReaderPreferences) => {
			const sanitized = sanitizeReaderPreferences(next);
			const nextJson = JSON.stringify(sanitized);
			if (nextJson === readerPrefsJsonRef.current) return;
			readerPrefsRef.current = sanitized;
			readerPrefsJsonRef.current = nextJson;
			setReaderPrefs(sanitized);
			try {
				if (sanitized.listDensity) {
					localStorage.setItem(LIST_DENSITY_STORAGE_KEY, sanitized.listDensity);
				}
			} catch {
				// Ignore storage quota errors
			}
			saveReaderPreferences(sanitized);
			scheduleCloudPrefsSync(nextJson);
		},
		[scheduleCloudPrefsSync],
	);

	// Sync readerPrefs across ArticleReader, DigestView, ArticleList, SettingsModal, and other tabs
	useEffect(() => {
		const onPrefsChanged = (e: Event) => {
			if (applyingFromCloudRef.current) return;
			const detail =
				e instanceof CustomEvent && e.detail && typeof e.detail === "object"
					? (e.detail as Partial<ReaderPreferences>)
					: null;
			const next = detail
				? sanitizeReaderPreferences({ ...readerPrefsRef.current, ...detail })
				: loadReaderPreferences();
			const nextJson = JSON.stringify(next);
			if (nextJson === readerPrefsJsonRef.current) return;
			readerPrefsRef.current = next;
			readerPrefsJsonRef.current = nextJson;
			setReaderPrefs(next);
			scheduleCloudPrefsSync(nextJson);
		};
		const onStorage = (e: StorageEvent) => {
			if (e.key && e.key !== READER_PREFS_STORAGE_KEY && e.key !== LIST_DENSITY_STORAGE_KEY) return;
			const next = loadReaderPreferences();
			const nextJson = JSON.stringify(next);
			if (nextJson === readerPrefsJsonRef.current) return;
			readerPrefsRef.current = next;
			readerPrefsJsonRef.current = nextJson;
			setReaderPrefs(next);
		};
		window.addEventListener(READER_PREFS_EVENT, onPrefsChanged);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener(READER_PREFS_EVENT, onPrefsChanged);
			window.removeEventListener("storage", onStorage);
		};
	}, [scheduleCloudPrefsSync]);

	// Merge cloud reader_prefs on initial load or external backend updates without overwriting active local edits
	const cloudReaderPrefsRaw = settingsQuery.data?.settings.reader_prefs;
	useEffect(() => {
		if (cloudReaderPrefsRaw === undefined) return;
		if (cloudReaderPrefsRaw === lastCloudPrefsRawRef.current) return;
		lastCloudPrefsRawRef.current = cloudReaderPrefsRaw;

		if (prefsSyncTimerRef.current !== null || pendingCloudSyncJsonRef.current !== null) {
			return;
		}

		const parsedCloud = parseCloudReaderPreferences(cloudReaderPrefsRaw);
		if (!parsedCloud) return;

		const merged = sanitizeReaderPreferences({ ...readerPrefsRef.current, ...parsedCloud });
		const mergedJson = JSON.stringify(merged);
		if (mergedJson === readerPrefsJsonRef.current) return;

		applyingFromCloudRef.current = true;
		try {
			readerPrefsRef.current = merged;
			readerPrefsJsonRef.current = mergedJson;
			setReaderPrefs(merged);
			try {
				if (merged.listDensity) {
					localStorage.setItem(LIST_DENSITY_STORAGE_KEY, merged.listDensity);
				}
			} catch {
				// Ignore storage quota errors
			}
			saveReaderPreferences(merged);
		} finally {
			applyingFromCloudRef.current = false;
		}
	}, [cloudReaderPrefsRaw]);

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
				setIncludeDuplicates(false);
			}
			const isParsedDigest = parsed.selection.kind === "view" && parsed.selection.view === "digest";
			if (!parsed.articleId || !isParsedDigest) {
				setActiveDigestContext(null);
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
			setIncludeDuplicates(false);
			setReadSourceFilter(null);
			setSelectedArticleId(null);
			setActiveDigestContext(null);
			setFocusMode(false);
			setRetainedArticle(null);
			setInstantSwitch(false);
			void articleTelemetry.flush(false);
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
	const isReaderFocusMode = focusMode && Boolean(selectedArticleId) && !isHealthMode;

	useEffect(() => {
		if (!selectedArticleId || isHealthMode) {
			setFocusMode(false);
		}
	}, [selectedArticleId, isHealthMode]);
	const selectedDigestDate = isDigestMode ? (selection.digestDate ?? null) : null;
	const isUnreadView = selection.kind === "view" && selection.view === "unread";
	const isSingleFeedView = selection.kind === "feed";
	const effectiveIncludeDuplicates = isSingleFeedView && includeDuplicates;
	const isUnreadFiltered = (isUnreadView || unreadOnly) && readSourceFilter !== "auto_decay";
	const trimmedDebouncedSearch = debouncedSearch.trim();
	const listScopeKey = useMemo(
		() =>
			JSON.stringify({
				selection,
				searchQuery: trimmedDebouncedSearch,
				unreadOnly,
				includeDuplicates: effectiveIncludeDuplicates,
				sortMode,
				readSourceFilter,
				windowDays,
			}),
		[selection, trimmedDebouncedSearch, unreadOnly, effectiveIncludeDuplicates, sortMode, readSourceFilter, windowDays],
	);

	useEffect(() => {
		setRetainedArticle(null);
	}, [listScopeKey]);

	const handleSortModeChange = useCallback((nextSort: ArticleSortMode) => {
		setSortMode((prev) => {
			if (prev === nextSort) return prev;
			savedListScrollTopRef.current = 0;
			if (listScrollRef.current) {
				listScrollRef.current.scrollTop = 0;
			}
			setRetainedArticle(null);
			return nextSort;
		});
	}, []);

	const articlesQuery = useInfiniteQuery<
		ArticlesPage,
		Error,
		ArticlesInfiniteData,
		readonly unknown[],
		number
	>({
		queryKey: [
			"articles",
			selection,
			trimmedDebouncedSearch,
			unreadOnly,
			effectiveIncludeDuplicates,
			sortMode,
			readSourceFilter,
			windowDays,
		],
		enabled: !isFullWidthView,
		initialPageParam: 0,
		placeholderData: keepPreviousData,
		queryFn: ({ pageParam }) =>
			api.getArticles({
				view: selection.kind === "view" ? selection.view : "all",
				feedId: selection.kind === "feed" ? selection.feedId : null,
				folderId: selection.kind === "folder" ? selection.folderId : null,
				q: trimmedDebouncedSearch || undefined,
				unreadOnly: readSourceFilter === "auto_decay" ? false : unreadOnly,
				includeDuplicates: effectiveIncludeDuplicates || undefined,
				readSource: readSourceFilter ?? undefined,
				windowDays: windowDays ?? undefined,
				sort: sortMode,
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
		enabled: Boolean(selectedArticleId) && !isHealthMode,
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

	const digestsQuery = useQuery({
		queryKey: ["digests"],
		enabled: isDigestMode,
		queryFn: api.getDigests,
	});

	const activeDigestDate = selectedDigestDate ?? digestsQuery.data?.digests[0]?.digest_date ?? null;

	const digestDetailQuery = useQuery({
		queryKey: ["digest-detail", activeDigestDate],
		enabled: isDigestMode && Boolean(activeDigestDate),
		queryFn: () => api.getDigestDetail(activeDigestDate!),
	});

	const activeArticleFeedId = useMemo(() => {
		if (!selectedArticleId || isHealthMode) return null;
		const detail = articleDetailQuery.data?.article;
		if (detail && detail.id === selectedArticleId) return detail.feed_id;
		const fromList = articles.find((a) => a.id === selectedArticleId);
		if (fromList) return fromList.feed_id;
		const fromDigest = digestDetailQuery.data?.articles.find((a) => a.id === selectedArticleId);
		return fromDigest?.feed_id ?? null;
	}, [selectedArticleId, isHealthMode, articleDetailQuery.data?.article, articles, digestDetailQuery.data?.articles]);

	const feedHealthQuery = useQuery({
		queryKey: ["feed-health", healthDays],
		enabled: isHealthMode,
		queryFn: () => api.getFeedHealth(healthDays),
	});

	const articlesSyncedAt = articlesQuery.data?.pages[0]?.synced_at ?? null;
	const hiddenDuplicateCount = isSingleFeedView ? (articlesQuery.data?.pages[0]?.hidden_duplicate_count ?? 0) : 0;
	const latestGlobalFetchedAt = feedsQuery.data?.counts.latest_fetched_at ?? 0;
	const hasPotentialNewArticles =
		!isFullWidthView && articlesSyncedAt !== null && latestGlobalFetchedAt > articlesSyncedAt;

	const articleUpdatesQuery = useQuery({
		queryKey: [
			"article-updates",
			selection,
			trimmedDebouncedSearch,
			unreadOnly,
			effectiveIncludeDuplicates,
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
				includeDuplicates: effectiveIncludeDuplicates || undefined,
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
		queryClient.invalidateQueries({ queryKey: ["digests"] });
		queryClient.invalidateQueries({ queryKey: ["digest-detail"] });
		if (selectedArticleId) {
			queryClient.invalidateQueries({ queryKey: ["article", selectedArticleId] });
		}
	}, [queryClient, selectedArticleId]);

	// Helpers for optimistic cache updates across infinite article pages, detail, digests, feeds, and folders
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

	const patchArticleInDigestCaches = useCallback(
		(articleId: string, patch: { is_read?: boolean; is_starred?: boolean }) => {
			const affectedDateDeltas = new Map<string, number>();

			queryClient.setQueriesData<DigestDetail>({ queryKey: ["digest-detail"] }, (old) => {
				if (!old?.articles) return old;
				let changed = false;
				let unreadDelta = 0;
				const nextArticles = old.articles.map((item) => {
					if (item.id !== articleId) return item;
					const nextRead = patch.is_read !== undefined ? patch.is_read : item.is_read;
					const nextStarred = patch.is_starred !== undefined ? patch.is_starred : item.is_starred;
					if (nextRead === item.is_read && nextStarred === item.is_starred) return item;
					changed = true;
					if (nextRead !== item.is_read) {
						unreadDelta += nextRead ? -1 : 1;
					}
					return { ...item, is_read: nextRead, is_starred: nextStarred };
				});
				if (!changed) return old;
				if (unreadDelta !== 0) {
					affectedDateDeltas.set(old.digest_date, unreadDelta);
				}
				return {
					...old,
					articles: nextArticles,
					unread_count: nextArticles.filter((a) => !a.is_read).length,
				};
			});

			if (affectedDateDeltas.size > 0) {
				queryClient.setQueryData<DigestsCache>(["digests"], (old) => {
					if (!old) return old;
					return {
						digests: old.digests.map((d) => {
							const delta = affectedDateDeltas.get(d.digest_date);
							if (delta === undefined || typeof d.unread_count !== "number") return d;
							return {
								...d,
								unread_count: Math.max(0, Math.min(d.article_count, d.unread_count + delta)),
							};
						}),
					};
				});
			}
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
		mutationFn: (options?: DigestGenerateOptions) => api.generateDigest(options),
		onSuccess: ({ digest }) => {
			queryClient.setQueryData<DigestDetail>(["digest-detail", digest.digest_date], digest);
			queryClient.setQueryData<DigestsCache>(["digests"], (old) => {
				const list = old?.digests ?? [];
				const without = list.filter((d) => d.digest_date !== digest.digest_date);
				return { digests: [digest, ...without] };
			});
			queryClient.invalidateQueries({ queryKey: ["digests"] });

			const nextSelection: NavSelection = {
				kind: "view",
				view: "digest",
				digestDate: digest.digest_date,
			};
			const nextPath = buildRoutePath(nextSelection, null, digest.digest_date);
			setSelection(nextSelection);
			setSelectedArticleId(null);
			setActiveDigestContext(null);
			if (nextPath !== window.location.pathname) {
				replaceHistoryEntry({ __cfRss: true, layer: "list", inApp: true }, nextPath);
			}

			if (digest.meta?.used_fallback) {
				notify("简报已生成，但 AI 模型暂不可用，已切换为结构化保底汇总", "warning", { durationMs: 5500 });
			} else if (digest.meta?.edition_type === "weekly") {
				notify("本周信息周报已生成");
			} else {
				notify("今日简报已生成");
			}
		},
		onError: (err) => notify(err instanceof Error ? err.message : "生成简报失败", "error"),
	});

	const markDigestReadMutation = useMutation({
		mutationFn: (date: string) => api.markDigestRead(date),
		onMutate: async (date: string) => {
			const digestDetailSnapshot = queryClient.getQueryData<DigestDetail>(["digest-detail", date]);
			const digestsSnapshot = queryClient.getQueryData<DigestsCache>(["digests"]);
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);

			const unreadArticles = (digestDetailSnapshot?.articles ?? []).filter((a) => !a.is_read);
			const unreadIds = new Set(unreadArticles.map((a) => a.id));
			const nowSec = Math.floor(Date.now() / 1000);

			if (digestDetailSnapshot) {
				queryClient.setQueryData<DigestDetail>(["digest-detail", date], {
					...digestDetailSnapshot,
					unread_count: 0,
					articles: digestDetailSnapshot.articles.map((a) => (a.is_read ? a : { ...a, is_read: true })),
				});
			}

			queryClient.setQueryData<DigestsCache>(["digests"], (old) => {
				if (!old) return old;
				return {
					digests: old.digests.map((d) => (d.digest_date === date ? { ...d, unread_count: 0 } : d)),
				};
			});

			if (unreadIds.size > 0) {
				patchArticlesInCaches((item) =>
					unreadIds.has(item.id) ? { ...item, is_read: true, read_at: nowSec } : item,
				);
				for (const art of unreadArticles) {
					queryClient.setQueryData<ArticleDetailCache>(["article", art.id], (old) =>
						old ? { article: { ...old.article, is_read: true, read_at: nowSec } } : old,
					);
					const feedType = feedsRef.current.find((f) => f.id === art.feed_id)?.type;
					adjustFeedAndFolderCounts({
						feedId: art.feed_id,
						unreadDelta: -1,
						isHighScore: isHighScoreArticle(art),
						isNewsletter: feedType === "newsletter",
					});
				}
			}

			return {
				date,
				digestDetailSnapshot,
				digestsSnapshot,
				articlesSnapshots,
				feedsSnapshot,
				foldersSnapshot,
			};
		},
		onSuccess: ({ updated }, date) => {
			notify(updated > 0 ? `已将本期简报中 ${updated} 篇未读文章标为已读` : "本期简报已全部读完");
			queryClient.invalidateQueries({ queryKey: ["feeds"] });
			queryClient.invalidateQueries({ queryKey: ["folders"] });
			queryClient.invalidateQueries({ queryKey: ["articles"] });
			queryClient.invalidateQueries({ queryKey: ["digests"] });
			queryClient.invalidateQueries({ queryKey: ["digest-detail", date] });
		},
		onError: (err, _date, ctx) => {
			if (ctx) {
				queryClient.setQueryData(["digest-detail", ctx.date], ctx.digestDetailSnapshot);
				queryClient.setQueryData(["digests"], ctx.digestsSnapshot);
				for (const [key, data] of ctx.articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["feeds"], ctx.feedsSnapshot);
				queryClient.setQueryData(["folders"], ctx.foldersSnapshot);
			}
			notify(err instanceof Error ? `标为已读失败：${err.message}` : "标为已读失败，已恢复状态", "error");
		},
	});

	const markArticleReadOptimistically = useCallback(
		async (
			target: {
				id: string;
				feed_id: string;
				ai_score: number | null;
				is_boosted?: boolean;
				feed_type?: string;
			},
			readSource: ArticleReadSource = "manual",
		): Promise<boolean> => {
			const nowSec = Math.floor(Date.now() / 1000);
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", target.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
			const digestDetailsSnapshots = queryClient.getQueriesData<DigestDetail>({ queryKey: ["digest-detail"] });
			const digestsSnapshot = queryClient.getQueryData<DigestsCache>(["digests"]);

			const feedType = target.feed_type ?? feedsRef.current.find((f) => f.id === target.feed_id)?.type;

			// Optimistically update list, detail, digest, and sidebar unread counts immediately
			patchArticlesInCaches((item) =>
				item.id === target.id ? { ...item, is_read: true, read_at: nowSec } : item,
			);
			queryClient.setQueryData<ArticleDetailCache>(["article", target.id], (old) =>
				old ? { article: { ...old.article, is_read: true, read_at: nowSec } } : old,
			);
			patchArticleInDigestCaches(target.id, { is_read: true });
			adjustFeedAndFolderCounts({
				feedId: target.feed_id,
				unreadDelta: -1,
				isHighScore: isHighScoreArticle(target),
				isNewsletter: feedType === "newsletter",
			});

			try {
				await api.updateArticle(target.id, { is_read: true, read_source: readSource });
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["folders"] });
				return true;
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				for (const [key, data] of digestDetailsSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["digests"], digestsSnapshot);
				queryClient.setQueryData(["article", target.id], detailSnapshot);
				queryClient.setQueryData(["feeds"], feedsSnapshot);
				queryClient.setQueryData(["folders"], foldersSnapshot);
				notify(err instanceof Error ? `标记已读失败：${err.message}` : "标记已读失败，已恢复状态", "error");
				return false;
			}
		},
		[queryClient, patchArticlesInCaches, patchArticleInDigestCaches, adjustFeedAndFolderCounts, notify],
	);

	const handleSelectArticle = useCallback(
		async (article: ArticleSummary, options?: { rapid?: boolean }) => {
			const nextPath = buildRoutePath(selection, article.id);
			const currentState = getCurrentHistoryState();
			const isOpeningFromList = !selectedArticleId;
			const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;

			setInstantSwitch(Boolean(options?.rapid));
			setActiveDigestContext(null);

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
				const ok = await markArticleReadOptimistically(article, "open");
				if (ok && isUnreadFiltered && articlesQuery.hasNextPage && !articlesQuery.isFetchingNextPage) {
					const remainingUnread = rawArticles.filter((a) => !a.is_read && a.id !== article.id).length;
					if (remainingUnread < 15) {
						void articlesQuery.fetchNextPage();
					}
				}
			}
		},
		[
			selection,
			selectedArticleId,
			isUnreadFiltered,
			articles,
			listScopeKey,
			articlesQuery,
			rawArticles,
			markArticleReadOptimistically,
		],
	);

	const handleBackToList = useCallback(() => {
		const currentState = getCurrentHistoryState();
		const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;

		const performClose = () => {
			setActiveDigestContext(null);
			setFocusMode(false);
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
		async (article: ArticleSummary | ArticleDetail | DigestHydratedArticle) => {
			const nextIsRead = !article.is_read;
			const nowSec = nextIsRead ? Math.floor(Date.now() / 1000) : null;
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
			const digestDetailsSnapshots = queryClient.getQueriesData<DigestDetail>({ queryKey: ["digest-detail"] });
			const digestsSnapshot = queryClient.getQueryData<DigestsCache>(["digests"]);
			const prevRetained = retainedArticle;

			const feedType =
				"feed_type" in article && article.feed_type
					? article.feed_type
					: feedsRef.current.find((f) => f.id === article.feed_id)?.type;

			if (isUnreadFiltered && !isDigestMode && selectedArticleId === article.id && "guid" in article) {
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
			patchArticleInDigestCaches(article.id, { is_read: nextIsRead });
			adjustFeedAndFolderCounts({
				feedId: article.feed_id,
				unreadDelta: nextIsRead ? -1 : 1,
				isHighScore: isHighScoreArticle(article),
				isNewsletter: feedType === "newsletter",
			});

			try {
				await api.updateArticle(article.id, {
					is_read: nextIsRead,
					...(nextIsRead ? { read_source: "manual" as const } : {}),
				});
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["folders"] });
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				for (const [key, data] of digestDetailsSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["digests"], digestsSnapshot);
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
			isDigestMode,
			selectedArticleId,
			articles,
			listScopeKey,
			patchArticlesInCaches,
			patchArticleInDigestCaches,
			adjustFeedAndFolderCounts,
			notify,
		],
	);

	const handleToggleStar = useCallback(
		async (article: ArticleSummary | ArticleDetail | DigestHydratedArticle) => {
			const nextStarred = !article.is_starred;
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const digestDetailsSnapshots = queryClient.getQueriesData<DigestDetail>({ queryKey: ["digest-detail"] });

			patchArticlesInCaches((item) => (item.id === article.id ? { ...item, is_starred: nextStarred } : item));
			queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
				old ? { article: { ...old.article, is_starred: nextStarred } } : old,
			);
			patchArticleInDigestCaches(article.id, { is_starred: nextStarred });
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
				for (const [key, data] of digestDetailsSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["article", article.id], detailSnapshot);
				queryClient.setQueryData(["feeds"], feedsSnapshot);
				notify(err instanceof Error ? `收藏操作失败：${err.message}` : "收藏操作失败，已恢复状态", "error");
			}
		},
		[queryClient, patchArticlesInCaches, patchArticleInDigestCaches, adjustFeedAndFolderCounts, notify, selection],
	);

	const handleSummarizeArticle = useCallback(
		async (mode: ArticleSummarizeMode = "standard") => {
			const targetId = selectedArticleId;
			if (!targetId) return;
			try {
				const { summary } = await api.summarizeArticle(targetId, mode);
				queryClient.setQueryData<ArticleDetailCache>(["article", targetId], (old) => {
					if (!old) return old;
					return {
						article: {
							...old.article,
							title_zh: summary.title_zh ?? old.article.title_zh,
							ai_tldr: summary.tldr,
							ai_points: summary.points,
							ai_tags: summary.tags,
							ai_score: summary.score,
							ai_score_100: summary.score_100 !== undefined ? summary.score_100 : old.article.ai_score_100,
							ai_content_type:
								summary.content_type !== undefined ? summary.content_type : old.article.ai_content_type,
							ai_meta: summary.meta !== undefined ? summary.meta : old.article.ai_meta,
							ai_status: "done",
							ai_error: null,
						},
					};
				});
				patchArticlesInCaches((item) =>
					item.id === targetId
						? {
								...item,
								title_zh: summary.title_zh ?? item.title_zh,
								ai_tldr: summary.tldr,
								ai_points: summary.points,
								ai_tags: summary.tags,
								ai_score: summary.score,
								ai_score_100: summary.score_100 !== undefined ? summary.score_100 : item.ai_score_100,
								ai_content_type:
									summary.content_type !== undefined ? summary.content_type : item.ai_content_type,
								ai_meta: summary.meta !== undefined ? summary.meta : item.ai_meta,
								ai_status: "done",
								ai_error: null,
							}
						: item,
				);
				queryClient.setQueriesData<DigestDetail>({ queryKey: ["digest-detail"] }, (old) => {
					if (!old?.articles) return old;
					let changed = false;
					const nextArticles = old.articles.map((a) => {
						if (a.id !== targetId) return a;
						changed = true;
						return {
							...a,
							title_zh: summary.title_zh ?? a.title_zh,
							ai_tldr: summary.tldr,
							ai_tags: summary.tags,
							ai_score: summary.score,
							ai_score_100: summary.score_100 !== undefined ? summary.score_100 : a.ai_score_100,
							ai_content_type: summary.content_type !== undefined ? summary.content_type : a.ai_content_type,
							ai_meta: summary.meta !== undefined ? summary.meta : a.ai_meta,
						};
					});
					return changed ? { ...old, articles: nextArticles } : old;
				});
				notify(mode === "deep" ? "深度拆解已生成" : "AI 摘要已更新");
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["feed-health"] });
				queryClient.invalidateQueries({ queryKey: ["settings"] });
			} catch (err) {
				notify(
					err instanceof Error ? err.message : "AI 摘要失败（请检查 Workers AI 或外部密钥）",
					"error",
				);
			}
		},
		[selectedArticleId, queryClient, patchArticlesInCaches, notify],
	);

	const handleQuickDislike = useCallback(
		async (article: ArticleSummary) => {
			if (article.is_disliked) return;
			const nowSec = Math.floor(Date.now() / 1000);
			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const detailSnapshot = queryClient.getQueryData<ArticleDetailCache>(["article", article.id]);
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
			const prevRetained = retainedArticle;

			patchArticlesInCaches((item) =>
				item.id === article.id
					? {
							...item,
							is_disliked: true,
							is_starred: false,
							is_read: true,
							read_at: item.read_at ?? nowSec,
							read_source: "dislike",
						}
					: item,
			);
			queryClient.setQueryData<ArticleDetailCache>(["article", article.id], (old) =>
				old
					? {
							article: {
								...old.article,
								is_disliked: true,
								is_starred: false,
								is_read: true,
								read_at: old.article.read_at ?? nowSec,
								read_source: "dislike",
							},
						}
					: old,
			);
			if (!article.is_read) {
				const feedType = article.feed_type ?? feedsRef.current.find((f) => f.id === article.feed_id)?.type;
				adjustFeedAndFolderCounts({
					feedId: article.feed_id,
					unreadDelta: -1,
					isHighScore: isHighScoreArticle(article),
					isNewsletter: feedType === "newsletter",
				});
			}
			if (article.is_starred) {
				adjustFeedAndFolderCounts({
					feedId: article.feed_id,
					starredDelta: -1,
				});
			}
			if (selectedArticleId === article.id) {
				setRetainedArticle(null);
			}
			notify("已标记不感兴趣，将用于优化后续推荐");

			try {
				await api.updateArticle(article.id, { is_disliked: true, read_source: "dislike" });
				invalidateAll();
			} catch (err) {
				for (const [key, data] of articlesSnapshots) {
					queryClient.setQueryData(key, data);
				}
				queryClient.setQueryData(["article", article.id], detailSnapshot);
				queryClient.setQueryData(["feeds"], feedsSnapshot);
				queryClient.setQueryData(["folders"], foldersSnapshot);
				setRetainedArticle(prevRetained);
				notify(err instanceof Error ? `操作失败：${err.message}` : "操作失败，已恢复状态", "error");
			}
		},
		[
			queryClient,
			retainedArticle,
			selectedArticleId,
			patchArticlesInCaches,
			adjustFeedAndFolderCounts,
			notify,
			invalidateAll,
		],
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
		const currentKey = [
			"articles",
			selection,
			trimmedDebouncedSearch,
			unreadOnly,
			effectiveIncludeDuplicates,
			sortMode,
			readSourceFilter,
			windowDays,
		];
		queryClient.setQueryData<ArticlesInfiniteData>(currentKey, (old) => {
			if (!old?.pages) return old;
			return {
				...old,
				pages: old.pages.map((page) => ({
					...page,
					articles: page.articles.map((item) =>
						item.is_read ? item : { ...item, is_read: true, read_at: nowSec, read_source: "mark_all" },
					),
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
		effectiveIncludeDuplicates,
		sortMode,
		readSourceFilter,
		windowDays,
		adjustFeedAndFolderCounts,
		listTitle,
		notify,
	]);

	const handleCatchUpArticles = useCallback(
		(articleIds: string[]) => {
			const idSet = new Set(articleIds);
			if (idSet.size === 0) return;

			if (pendingMarkAllReadRef.current) {
				void commitPendingMarkAllRead();
			}

			const targetUnread = articles.filter((a) => idSet.has(a.id) && !a.is_read);
			if (targetUnread.length === 0) return;
			const targetIds = targetUnread.map((a) => a.id);

			const articlesSnapshots = queryClient.getQueriesData<ArticlesInfiniteData>({ queryKey: ["articles"] });
			const feedsSnapshot = queryClient.getQueryData<FeedsCache>(["feeds"]);
			const foldersSnapshot = queryClient.getQueryData<FoldersCache>(["folders"]);
			const retainedSnapshot = retainedArticle;
			const nowSec = Math.floor(Date.now() / 1000);

			setRetainedArticle(null);
			const currentKey = [
				"articles",
				selection,
				trimmedDebouncedSearch,
				unreadOnly,
				effectiveIncludeDuplicates,
				sortMode,
				readSourceFilter,
				windowDays,
			];
			queryClient.setQueryData<ArticlesInfiniteData>(currentKey, (old) => {
				if (!old?.pages) return old;
				return {
					...old,
					pages: old.pages.map((page) => ({
						...page,
						articles: page.articles.map((item) =>
							idSet.has(item.id) && !item.is_read
								? { ...item, is_read: true, read_at: nowSec, read_source: "catchup" }
								: item,
						),
					})),
				};
			});

			for (const item of targetUnread) {
				const feedType = item.feed_type ?? feedsRef.current.find((f) => f.id === item.feed_id)?.type;
				adjustFeedAndFolderCounts({
					feedId: item.feed_id,
					unreadDelta: -1,
					isHighScore: isHighScoreArticle(item),
					isNewsletter: feedType === "newsletter",
				});
			}

			pendingMarkAllReadRef.current = {
				payload: { articleIds: targetIds, readSource: "catchup" },
				articlesSnapshots,
				feedsSnapshot,
				foldersSnapshot,
				retainedSnapshot,
			};

			notify(`已将以上 ${targetUnread.length} 篇标为已读`, "info", {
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
						notify("已撤销标为已读");
					},
				},
			});
		},
		[
			articles,
			commitPendingMarkAllRead,
			queryClient,
			retainedArticle,
			selection,
			trimmedDebouncedSearch,
			unreadOnly,
			effectiveIncludeDuplicates,
			sortMode,
			readSourceFilter,
			windowDays,
			adjustFeedAndFolderCounts,
			notify,
		],
	);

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

	const handleSelectDigestDate = useCallback((date: string) => {
		const nextSelection: NavSelection = { kind: "view", view: "digest", digestDate: date };
		const nextPath = buildRoutePath(nextSelection, null, date);
		setSelection(nextSelection);
		setSelectedArticleId(null);
		setActiveDigestContext(null);
		if (nextPath !== window.location.pathname) {
			pushHistoryEntry({ __cfRss: true, layer: "list", inApp: true }, nextPath);
		}
	}, []);

	// Open an article directly from DigestView (preserves /digest/:date/articles/:id and auto-marks read)
	const handleOpenDigestArticle = useCallback(
		async (
			articleId: string,
			digestDate?: string,
			options?: { replace?: boolean; context?: DigestArticleContext | null },
		) => {
			const targetDate = digestDate || activeDigestDate || undefined;
			const targetSelection: NavSelection = {
				kind: "view",
				view: "digest",
				...(targetDate ? { digestDate: targetDate } : {}),
			};
			const nextPath = buildRoutePath(targetSelection, articleId, targetDate);
			const currentState = getCurrentHistoryState();
			const isOpeningFromDigest = !selectedArticleId;
			const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;

			if (options?.context && (options.context.whyItMatters || options.context.readingAngle)) {
				setActiveDigestContext(options.context);
			} else {
				const matchedMustRead = digestDetailQuery.data?.content_json?.must_reads?.find(
					(item) => item.article_id === articleId,
				);
				if (matchedMustRead) {
					setActiveDigestContext({
						digestId: options?.context?.digestId ?? digestDetailQuery.data?.id,
						digestDate: options?.context?.digestDate ?? targetDate,
						whyItMatters: matchedMustRead.why_it_matters,
						readingAngle: matchedMustRead.reading_angle,
					});
				} else {
					setActiveDigestContext(options?.context ?? null);
				}
			}

			setSelection(targetSelection);
			setRetainedArticle(null);
			setInstantSwitch(false);

			if (isOpeningFromDigest && !options?.replace) {
				pushHistoryEntry({ __cfRss: true, layer: "article", inApp: true }, nextPath);
			} else {
				replaceHistoryEntry(
					{
						__cfRss: true,
						layer: "article",
						...(currentState?.inApp ? { inApp: true as const } : {}),
					},
					nextPath,
				);
			}

			if (isOpeningFromDigest && isMobileViewport) {
				runViewTransition(() => setSelectedArticleId(articleId), "vt-forward");
			} else {
				setSelectedArticleId(articleId);
			}

			const digestArticle = digestDetailQuery.data?.articles.find((a) => a.id === articleId);
			const cachedDetail = queryClient.getQueryData<ArticleDetailCache>(["article", articleId])?.article;
			const known = digestArticle ?? cachedDetail;

			if (known) {
				if (!known.is_read) {
					const feedType =
						"feed_type" in known && known.feed_type
							? known.feed_type
							: feedsRef.current.find((f) => f.id === known.feed_id)?.type;
					await markArticleReadOptimistically({
						id: known.id,
						feed_id: known.feed_id,
						ai_score: known.ai_score,
						is_boosted: known.is_boosted,
						feed_type: feedType,
					});
				}
			} else {
				try {
					await api.updateArticle(articleId, { is_read: true });
					queryClient.invalidateQueries({ queryKey: ["feeds"] });
					queryClient.invalidateQueries({ queryKey: ["folders"] });
					queryClient.invalidateQueries({ queryKey: ["digests"] });
					queryClient.invalidateQueries({ queryKey: ["digest-detail"] });
					queryClient.invalidateQueries({ queryKey: ["article", articleId] });
				} catch {
					// Ignore non-blocking fallback error
				}
			}
		},
		[
			activeDigestDate,
			selectedArticleId,
			digestDetailQuery.data?.id,
			digestDetailQuery.data?.articles,
			digestDetailQuery.data?.content_json?.must_reads,
			queryClient,
			markArticleReadOptimistically,
		],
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
			if (e.defaultPrevented) return;
			if (document.querySelector('[aria-modal="true"]')) return;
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
				if (focusMode) {
					e.preventDefault();
					setFocusMode(false);
					return;
				}
				if (selectedArticleId && (isDigestMode || (typeof window !== "undefined" && window.innerWidth < 768))) {
					e.preventDefault();
					handleBackToList();
				}
				return;
			}

			// Reader reading-flow shortcuts (active whenever an article is open in normal or digest mode)
			if (selectedArticleId && !isHealthMode) {
				if (e.key === " " || e.code === "Space" || e.key === "PageDown" || e.key === "PageUp") {
					e.preventDefault();
					window.dispatchEvent(
						new CustomEvent("cf-rss-reader-scroll", {
							detail: {
								direction: e.shiftKey || e.key === "PageUp" ? "up" : "down",
								page: true,
							},
						}),
					);
					return;
				}
				if (e.key === "z" && !e.shiftKey) {
					e.preventDefault();
					setFocusMode((v) => !v);
					return;
				}
				if (e.key === "t" && !e.shiftKey) {
					e.preventDefault();
					window.dispatchEvent(
						new CustomEvent("cf-rss-reader-action", { detail: { action: "toggle-translate" } }),
					);
					return;
				}
				if (e.key === "f" && !e.shiftKey) {
					e.preventDefault();
					window.dispatchEvent(
						new CustomEvent("cf-rss-reader-action", { detail: { action: "fetch-fulltext" } }),
					);
					return;
				}
				if (e.key === "a" && !e.shiftKey) {
					e.preventDefault();
					window.dispatchEvent(new CustomEvent("cf-rss-reader-action", { detail: { action: "toggle-ai" } }));
					return;
				}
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

			// Support article reading shortcuts while reading an article opened from DigestView
			if (isDigestMode && selectedArticleId) {
				const activeDigestArticle = articleDetailQuery.data?.article ?? null;
				const digestItems = digestDetailQuery.data?.articles ?? [];
				const dIdx = digestItems.findIndex((a) => a.id === selectedArticleId);
				if (e.key === "j" && !e.shiftKey && dIdx >= 0 && dIdx < digestItems.length - 1) {
					e.preventDefault();
					void handleOpenDigestArticle(digestItems[dIdx + 1].id, activeDigestDate ?? undefined, { replace: true });
				} else if (e.key === "k" && !e.shiftKey && dIdx > 0) {
					e.preventDefault();
					void handleOpenDigestArticle(digestItems[dIdx - 1].id, activeDigestDate ?? undefined, { replace: true });
				} else if (e.key === "m" && !e.shiftKey && activeDigestArticle) {
					e.preventDefault();
					void handleToggleRead(activeDigestArticle);
				} else if (e.key === "s" && !e.shiftKey && activeDigestArticle) {
					e.preventDefault();
					void handleToggleStar(activeDigestArticle);
				} else if (e.key === "x" && !e.shiftKey && activeDigestArticle) {
					e.preventDefault();
					void handleToggleDislike(activeDigestArticle);
				} else if (e.key === "o" && !e.shiftKey && activeDigestArticle?.url) {
					e.preventDefault();
					window.open(activeDigestArticle.url, "_blank", "noopener,noreferrer");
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
		isDigestMode,
		isHealthMode,
		isUnreadView,
		focusMode,
		articles,
		selectedArticleId,
		articleDetailQuery.data,
		digestDetailQuery.data?.articles,
		activeDigestDate,
		selection,
		searchInput,
		handleClearSearch,
		handleBackToList,
		handleSelectArticle,
		handleOpenDigestArticle,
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

	const handleOpenArticleById = useCallback(
		(id: string) => {
			setActiveDigestContext(null);
			const found = articles.find((a) => a.id === id);
			if (found) {
				void handleSelectArticle(found);
				return;
			}
			const nextPath = buildRoutePath(selection, id);
			const currentState = getCurrentHistoryState();
			if (!selectedArticleId) {
				pushHistoryEntry({ __cfRss: true, layer: "article", inApp: true }, nextPath);
			} else if (selectedArticleId !== id) {
				replaceHistoryEntry(
					{
						__cfRss: true,
						layer: "article",
						...(currentState?.inApp ? { inApp: true as const } : {}),
					},
					nextPath,
				);
			}
			setSelectedArticleId(id);
		},
		[articles, handleSelectArticle, selection, selectedArticleId],
	);

	const unmergeArticleMutation = useMutation({
		mutationFn: (articleId: string) => api.unmergeArticle(articleId, { restoreUnread: false, triggerPipeline: true }),
		onSuccess: (data, articleId) => {
			queryClient.invalidateQueries({ queryKey: ["articles"] });
			queryClient.invalidateQueries({ queryKey: ["feeds"] });
			queryClient.invalidateQueries({ queryKey: ["folders"] });
			queryClient.invalidateQueries({ queryKey: ["feed-health"] });
			queryClient.invalidateQueries({ queryKey: ["dedup-stats"] });
			queryClient.invalidateQueries({ queryKey: ["article", articleId] });
			if (selectedArticleId && selectedArticleId !== articleId) {
				queryClient.invalidateQueries({ queryKey: ["article", selectedArticleId] });
			}
			if (data.result?.formerCanonicalId) {
				queryClient.invalidateQueries({ queryKey: ["article", data.result.formerCanonicalId] });
			}
			notify("已拆分为独立文章，后续不再自动合并");
		},
		onError: (err) => notify(err instanceof Error ? err.message : "拆分失败，请重试", "error"),
	});

	const promoteArticleMutation = useMutation({
		mutationFn: (articleId: string) => api.promoteArticle(articleId),
		onSuccess: (data, articleId) => {
			const nextId = data.result?.newCanonicalId || articleId;
			queryClient.invalidateQueries({ queryKey: ["articles"] });
			queryClient.invalidateQueries({ queryKey: ["feeds"] });
			queryClient.invalidateQueries({ queryKey: ["folders"] });
			queryClient.invalidateQueries({ queryKey: ["feed-health"] });
			queryClient.invalidateQueries({ queryKey: ["article", nextId] });
			if (selectedArticleId && selectedArticleId !== nextId) {
				queryClient.invalidateQueries({ queryKey: ["article", selectedArticleId] });
			}
			if (data.result?.oldCanonicalId) {
				queryClient.invalidateQueries({ queryKey: ["article", data.result.oldCanonicalId] });
			}
			if (selectedArticleId !== nextId) {
				const nextPath = buildRoutePath(selection, nextId);
				const currentState = getCurrentHistoryState();
				replaceHistoryEntry(
					{
						__cfRss: true,
						layer: "article",
						...(currentState?.inApp ? { inApp: true as const } : {}),
					},
					nextPath,
				);
				setSelectedArticleId(nextId);
			}
			notify("已提升为该合并组的主文章");
		},
		onError: (err) => notify(err instanceof Error ? err.message : "设为主文章失败，请重试", "error"),
	});

	const isMutatingCluster = unmergeArticleMutation.isPending || promoteArticleMutation.isPending;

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
			{/* Desktop Sidebar (collapsible, hidden in Zen focus mode) */}
			{!sidebarCollapsed && (
				<div className={isReaderFocusMode ? "hidden" : "hidden h-full md:block"}>{renderSidebar(false)}</div>
			)}
			{sidebarCollapsed && isFullWidthView && !selectedArticleId && (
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
				selectedArticleId ? (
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
						className="flex min-w-0 flex-1 flex-col overflow-hidden"
					>
						{(() => {
							const digestItems = digestDetailQuery.data?.articles ?? [];
							const currentIndex = digestItems.findIndex((a) => a.id === selectedArticleId);
							const hasPrev = currentIndex > 0;
							const hasNext = currentIndex >= 0 && currentIndex < digestItems.length - 1;
							const prevItem = hasPrev ? digestItems[currentIndex - 1] : null;
							const nextItem = hasNext ? digestItems[currentIndex + 1] : null;
							const digestArticleError =
								selectedArticleId && articleDetailQuery.isError
									? articleDetailQuery.error instanceof Error
										? articleDetailQuery.error.message
										: "文章加载失败或已不存在"
									: null;
							const digestHeading =
								digestDetailQuery.data?.content_json?.headline ||
								digestDetailQuery.data?.meta?.lead_headline ||
								digestDetailQuery.data?.title ||
								(activeDigestDate ? `${activeDigestDate} 每日简报` : "每日简报");

							return (
								<>
									{/* Desktop Return-to-Digest Breadcrumb Bar */}
									<div className="hidden h-11 shrink-0 items-center justify-between gap-3 border-b border-stone-200/80 bg-stone-50/90 px-4 md:flex dark:border-stone-800/80 dark:bg-stone-900/70">
										<div className="flex min-w-0 items-center gap-2.5">
											<button
												type="button"
												onClick={handleBackToList}
												className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-stone-200/90 bg-white px-2.5 text-xs font-semibold text-stone-700 shadow-2xs transition hover:border-orange-300 hover:bg-orange-50/60 hover:text-orange-700 active:scale-[0.97] dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:border-orange-500/40 dark:hover:bg-orange-950/30 dark:hover:text-orange-300"
											>
												<ArrowLeft className="h-3.5 w-3.5" />
												<span>返回简报{activeDigestDate ? ` (${activeDigestDate})` : ""}</span>
											</button>
											<span className="truncate text-xs text-stone-500 dark:text-stone-400">{digestHeading}</span>
										</div>
										<div className="flex shrink-0 items-center gap-2 text-[11px] text-stone-400 tabular-nums dark:text-stone-500">
											{currentIndex >= 0 && (
												<span>
													第 {currentIndex + 1} / {digestItems.length} 篇
												</span>
											)}
											<kbd className="rounded border border-stone-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-700 dark:bg-stone-800 dark:text-stone-400">
												Esc
											</kbd>
										</div>
									</div>

									<div className="flex min-h-0 flex-1 overflow-hidden">
										<ArticleReader
											article={articleDetailQuery.data?.article ?? null}
											isLoading={articleDetailQuery.isLoading && Boolean(selectedArticleId)}
											error={digestArticleError}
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
												void handleOpenDigestArticle(id, activeDigestDate ?? undefined, { replace: true });
											}}
											onMarkReadAndNext={() => {
												const active = articleDetailQuery.data?.article;
												if (active && !active.is_read) {
													void handleToggleRead(active);
												}
												if (nextItem) {
													void handleOpenDigestArticle(nextItem.id, activeDigestDate ?? undefined, {
														replace: true,
													});
												} else {
													notify("已经是本期简报最后一篇");
												}
											}}
											onSearchTag={(tag) => {
												navigateToSelection({ kind: "view", view: "all" });
												setSearchInput(tag);
												setDebouncedSearch(tag);
											}}
											sidebarCollapsed={sidebarCollapsed}
											onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
											focusMode={isReaderFocusMode}
											onToggleFocusMode={() => setFocusMode((v) => !v)}
											digestContext={activeDigestContext}
											readerPrefs={readerPrefs}
											onReaderPrefsChange={handleReaderPrefsChange}
											onBack={handleBackToList}
											hasPrev={hasPrev}
											hasNext={hasNext}
											onPrev={() =>
												prevItem &&
												void handleOpenDigestArticle(prevItem.id, activeDigestDate ?? undefined, { replace: true })
											}
											onNext={() =>
												nextItem &&
												void handleOpenDigestArticle(nextItem.id, activeDigestDate ?? undefined, { replace: true })
											}
											onToggleRead={handleToggleRead}
											onToggleStar={handleToggleStar}
											onToggleDislike={handleToggleDislike}
											onSummarize={handleSummarizeArticle}
											onUnmergeArticle={async (id) => {
												await unmergeArticleMutation.mutateAsync(id);
											}}
											onPromoteArticle={async (id) => {
												await promoteArticleMutation.mutateAsync(id);
											}}
											isMutatingCluster={isMutatingCluster}
											onArticleUpdated={invalidateAll}
											onNotify={notify}
										/>
									</div>
								</>
							);
						})()}
					</div>
				) : (
					<DigestView
						digests={digestsQuery.data?.digests ?? []}
						selectedDate={activeDigestDate}
						onSelectDate={handleSelectDigestDate}
						digestDetail={digestDetailQuery.data ?? null}
						isLoading={digestsQuery.isLoading}
						isLoadingDetail={digestDetailQuery.isLoading}
						isGenerating={generateDigestMutation.isPending}
						isMarkingAllRead={markDigestReadMutation.isPending}
						folders={foldersQuery.data?.folders ?? []}
						defaultMinScore={Number(settingsQuery.data?.settings.digest_min_score) || 4}
						onGenerate={(options) => generateDigestMutation.mutate(options)}
						onMarkDigestRead={(date) => markDigestReadMutation.mutate(date)}
						onToggleArticleRead={(article) => void handleToggleRead(article)}
						onToggleArticleStar={(article) => void handleToggleStar(article)}
						onOpenMobileMenu={() => openOverlay("drawer")}
						onOpenArticle={(articleId, date) => void handleOpenDigestArticle(articleId, date)}
						onOpenDigestArticle={(articleId, context) =>
							void handleOpenDigestArticle(articleId, context?.digestDate, { context })
						}
					/>
				)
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
					{/* Article List: hidden on mobile when an article is open, and hidden on desktop in Zen focus mode */}
					<div
						ref={listPaneRef}
						className={`${isReaderFocusMode ? "hidden" : selectedArticleId ? "hidden md:flex" : "flex"} h-full w-full shrink-0 md:w-auto`}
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
							isSingleFeedView={isSingleFeedView}
							includeDuplicates={effectiveIncludeDuplicates}
							hiddenDuplicateCount={hiddenDuplicateCount}
							onToggleIncludeDuplicates={() => setIncludeDuplicates((v) => !v)}
							sortMode={sortMode}
							onSortModeChange={handleSortModeChange}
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
							onQuickDislike={(article) => void handleQuickDislike(article)}
							onCatchUpArticles={handleCatchUpArticles}
							readSourceFilter={readSourceFilter}
							onToggleAutoArchived={() =>
								setReadSourceFilter((prev) => (prev === "auto_decay" ? null : "auto_decay"))
							}
							autoArchivedCount={feedsQuery.data?.counts.auto_archived_recent_count ?? 0}
							windowDays={windowDays}
							onChangeWindowDays={setWindowDays}
							onOpenAddFeed={() => openOverlay("add-feed")}
							onOpenMobileMenu={() => openOverlay("drawer")}
							sidebarCollapsed={sidebarCollapsed}
							onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
							width={listWidth}
							instantSwitch={instantSwitch}
							listDensity={readerPrefs.listDensity}
						/>
					</div>

					{/* Desktop Draggable Column Divider */}
					{!isReaderFocusMode && (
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
					)}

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
									onSelectArticle={handleOpenArticleById}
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
									focusMode={isReaderFocusMode}
									onToggleFocusMode={() => setFocusMode((v) => !v)}
									digestContext={null}
									readerPrefs={readerPrefs}
									onReaderPrefsChange={handleReaderPrefsChange}
									onBack={handleBackToList}
									hasPrev={hasPrev}
									hasNext={hasNext}
									onPrev={() => prevItem && void handleSelectArticle(prevItem)}
									onNext={() => nextItem && void handleSelectArticle(nextItem)}
									onToggleRead={handleToggleRead}
									onToggleStar={handleToggleStar}
									onToggleDislike={handleToggleDislike}
									onSummarize={handleSummarizeArticle}
									onUnmergeArticle={async (id) => {
										await unmergeArticleMutation.mutateAsync(id);
									}}
									onPromoteArticle={async (id) => {
										await promoteArticleMutation.mutateAsync(id);
									}}
									isMutatingCluster={isMutatingCluster}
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
						if (prefsSyncTimerRef.current !== null) {
							window.clearTimeout(prefsSyncTimerRef.current);
							prefsSyncTimerRef.current = null;
						}
						pendingCloudSyncJsonRef.current = null;
						lastCloudPrefsRawRef.current = readerPrefsJsonRef.current;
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
					} ${
						activeToast.tone === "error"
							? "bg-red-600"
							: activeToast.tone === "warning"
								? "bg-amber-600"
								: "bg-stone-900 dark:bg-stone-800 dark:ring-white/10"
					}`}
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
