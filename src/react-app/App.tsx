import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArticleDetail, ArticleSummary, Feed, Folder } from "../shared/types";
import { ArticleList } from "./components/ArticleList";
import { ArticleReader } from "./components/ArticleReader";
import { DigestView } from "./components/DigestView";
import { FeedHealthView } from "./components/FeedHealthView";
import { AddFeedModal, EditFeedModal, FolderPolicyModal, OpmlModal, SettingsModal } from "./components/Modals";
import { type RefreshAllProgress, Sidebar } from "./components/Sidebar";
import { api } from "./lib/api";
import {
	buildRefreshFeedBatches,
	computeRetainedArticleIndex,
	resolveVisibleArticles,
	type RetainedArticleState,
} from "./lib/article-list";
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

export function App() {
	const queryClient = useQueryClient();
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const listScrollRef = useRef<HTMLDivElement | null>(null);
	const savedListScrollTopRef = useRef(0);

	const initialRouteRef = useRef<ParsedRoute | null>(null);
	if (!initialRouteRef.current) {
		initialRouteRef.current = readCurrentRoute();
	}

	const [selection, setSelection] = useState<NavSelection>(() => initialRouteRef.current!.selection);
	const [selectedArticleId, setSelectedArticleId] = useState<string | null>(() => initialRouteRef.current!.articleId);
	const [retainedArticle, setRetainedArticle] = useState<RetainedArticleState | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [unreadOnly, setUnreadOnly] = useState(false);
	const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

	const [showAddFeed, setShowAddFeed] = useState(false);
	const [editingFeed, setEditingFeed] = useState<Feed | null>(null);
	const [editingFolder, setEditingFolder] = useState<Folder | null>(null);
	const [showOpml, setShowOpml] = useState(false);
	const [showSettings, setShowSettings] = useState(false);
	const [healthDays, setHealthDays] = useState(30);

	const [toast, setToast] = useState<{ msg: string; tone: "info" | "error" } | null>(null);
	const [refreshProgress, setRefreshProgress] = useState<RefreshAllProgress | null>(null);
	const cancelRefreshAllRef = useRef(false);
	const isRefreshingAllRef = useRef(false);
	const [darkMode, setDarkMode] = useState(() => {
		if (typeof window === "undefined") return false;
		const saved = localStorage.getItem("cf-rss-theme");
		if (saved) return saved === "dark";
		return window.matchMedia("(prefers-color-scheme: dark)").matches;
	});

	useEffect(() => {
		document.documentElement.classList.toggle("dark", darkMode);
		localStorage.setItem("cf-rss-theme", darkMode ? "dark" : "light");
	}, [darkMode]);

	const clearAllOverlays = useCallback(() => {
		setMobileDrawerOpen(false);
		setShowAddFeed(false);
		setEditingFeed(null);
		setEditingFolder(null);
		setShowOpml(false);
		setShowSettings(false);
	}, []);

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

			setSelection((prev) => (isSameSelection(prev, parsed.selection) ? prev : parsed.selection));
			setSelectedArticleId(parsed.articleId);

			if (historyState?.layer === "overlay") {
				setMobileDrawerOpen(historyState.overlay === "drawer");
				setShowAddFeed(historyState.overlay === "add-feed");
				setShowOpml(historyState.overlay === "opml");
				setShowSettings(historyState.overlay === "settings");
				if (historyState.overlay !== "edit-feed") setEditingFeed(null);
				if (historyState.overlay !== "edit-folder") setEditingFolder(null);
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
			if (overlay === "drawer") setMobileDrawerOpen(true);
			else if (overlay === "add-feed") setShowAddFeed(true);
			else if (overlay === "edit-feed" && payload?.feed) setEditingFeed(payload.feed);
			else if (overlay === "edit-folder" && payload?.folder) setEditingFolder(payload.folder);
			else if (overlay === "opml") setShowOpml(true);
			else if (overlay === "settings") setShowSettings(true);

			const currentState = getCurrentHistoryState();
			const nextState = { __cfRss: true as const, layer: "overlay" as const, overlay, inApp: true as const };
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
		}
	}, [clearAllOverlays]);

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
			setSelectedArticleId(null);
			setRetainedArticle(null);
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
		[clearAllOverlays],
	);

	const notify = useCallback((msg: string, tone: "info" | "error" = "info") => {
		setToast({ msg, tone });
		setTimeout(() => {
			setToast((prev) => (prev?.msg === msg ? null : prev));
		}, 3500);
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

	const isDigestMode = selection.kind === "view" && selection.view === "digest";
	const isHealthMode = selection.kind === "view" && selection.view === "health";
	const isFullWidthView = isDigestMode || isHealthMode;
	const isUnreadFiltered = (selection.kind === "view" && selection.view === "unread") || unreadOnly;
	const listScopeKey = useMemo(
		() => JSON.stringify({ selection, searchQuery: searchQuery.trim(), unreadOnly }),
		[selection, searchQuery, unreadOnly],
	);

	useEffect(() => {
		setRetainedArticle(null);
	}, [listScopeKey]);

	const articlesQuery = useQuery({
		queryKey: ["articles", selection, searchQuery, unreadOnly],
		enabled: !isFullWidthView,
		queryFn: () =>
			api.getArticles({
				view: selection.kind === "view" ? selection.view : "all",
				feedId: selection.kind === "feed" ? selection.feedId : null,
				folderId: selection.kind === "folder" ? selection.folderId : null,
				q: searchQuery.trim() || undefined,
				unreadOnly,
				limit: 60,
			}),
	});

	const articleDetailQuery = useQuery({
		queryKey: ["article", selectedArticleId],
		enabled: Boolean(selectedArticleId) && !isFullWidthView,
		queryFn: () => api.getArticle(selectedArticleId!),
	});

	const rawArticles = articlesQuery.data?.articles ?? [];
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

	const articlesSyncedAt = articlesQuery.data?.synced_at ?? null;
	const latestGlobalFetchedAt = feedsQuery.data?.counts.latest_fetched_at ?? 0;
	const hasPotentialNewArticles =
		!isFullWidthView &&
		articlesSyncedAt !== null &&
		latestGlobalFetchedAt > articlesSyncedAt;

	const articleUpdatesQuery = useQuery({
		queryKey: [
			"article-updates",
			selection,
			searchQuery.trim(),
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
				q: searchQuery.trim() || undefined,
				unreadOnly,
			}),
	});

	const newArticlesCount = hasPotentialNewArticles ? (articleUpdatesQuery.data?.count ?? 0) : 0;

	const handleLoadNewArticles = useCallback(async () => {
		await articlesQuery.refetch();
		listScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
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
			if (result.status === "error") {
				notify(`重拉 RSS 失败：${result.error}`, "error");
			} else {
				const updated = result.updatedCount ?? 0;
				notify(`重拉完成：恢复更新 ${updated} 篇、新增 ${result.insertedCount} 篇文章`);
			}
			invalidateAll();
		},
		onError: (err) => notify(err instanceof Error ? err.message : "重拉 RSS 失败", "error"),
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
		async (article: ArticleSummary) => {
			const nextPath = buildRoutePath(selection, article.id);
			const currentState = getCurrentHistoryState();

			if (!selectedArticleId) {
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

			setSelectedArticleId(article.id);
			if (!article.is_read) {
				const nowSec = Math.floor(Date.now() / 1000);
				// Update list and detail caches in-place so the active article stays visible until switching away
				queryClient.setQueriesData<{ articles: ArticleSummary[]; has_more: boolean }>(
					{ queryKey: ["articles"] },
					(old) =>
						old
							? {
									...old,
									articles: old.articles.map((item) =>
										item.id === article.id ? { ...item, is_read: true, read_at: nowSec } : item,
									),
								}
							: old,
				);
				queryClient.setQueryData<{ article: ArticleDetail }>(["article", article.id], (old) =>
					old ? { article: { ...old.article, is_read: true, read_at: nowSec } } : old,
				);

				await api.updateArticle(article.id, { is_read: true }).catch(() => {});
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["folders"] });

				// Quietly top up unread list when remaining unread items run low (active article stays pinned via retainedArticle)
				if (isUnreadFiltered && articlesQuery.data?.has_more) {
					const remainingUnread = rawArticles.filter((a) => !a.is_read && a.id !== article.id).length;
					if (remainingUnread < 15) {
						queryClient.invalidateQueries({ queryKey: ["articles"] });
					}
				}
			}
		},
		[selection, selectedArticleId, queryClient, isUnreadFiltered, articles, listScopeKey, articlesQuery.data?.has_more, rawArticles],
	);

	const handleBackToList = useCallback(() => {
		const currentState = getCurrentHistoryState();
		if (currentState?.layer === "article" && currentState.inApp) {
			window.history.back();
			return;
		}
		const listPath = buildRoutePath(selection, null);
		replaceHistoryEntry({ __cfRss: true, layer: "list" }, listPath);
		setSelectedArticleId(null);
	}, [selection]);

	const handleToggleRead = useCallback(
		async (article: ArticleDetail) => {
			const nextIsRead = !article.is_read;
			if (isUnreadFiltered && selectedArticleId === article.id) {
				const idx = computeRetainedArticleIndex(articles, article.id, true);
				setRetainedArticle({
					scopeKey: listScopeKey,
					index: idx,
					article: { ...article, is_read: nextIsRead },
				});
			}
			await api.updateArticle(article.id, { is_read: nextIsRead });
			invalidateAll();
		},
		[invalidateAll, isUnreadFiltered, selectedArticleId, articles, listScopeKey],
	);

	const handleToggleStar = useCallback(
		async (article: ArticleDetail) => {
			await api.updateArticle(article.id, { is_starred: !article.is_starred });
			notify(!article.is_starred ? "已加入星标收藏" : "已取消收藏");
			invalidateAll();
		},
		[invalidateAll, notify],
	);

	const handleToggleDislike = useCallback(
		async (article: ArticleDetail) => {
			const nextDisliked = !article.is_disliked;
			await api.updateArticle(article.id, { is_disliked: nextDisliked });
			notify(nextDisliked ? "已标记不感兴趣，将用于优化你的兴趣画像" : "已取消不感兴趣标记");
			if (nextDisliked && selectedArticleId === article.id) {
				setRetainedArticle(null);
			}
			invalidateAll();
		},
		[invalidateAll, notify, selectedArticleId],
	);

	const handleMarkAllRead = useCallback(async () => {
		setRetainedArticle(null);
		await api.markAllRead({
			feedId: selection.kind === "feed" ? selection.feedId : undefined,
			folderId: selection.kind === "folder" ? selection.folderId : undefined,
			view: selection.kind === "view" ? selection.view : undefined,
		});
		notify("已全部标记为已读");
		invalidateAll();
	}, [selection, invalidateAll, notify]);

	// Keyboard shortcuts: j/k navigate, m read, s star, o open original, / search
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (mobileDrawerOpen || showAddFeed || editingFeed || editingFolder || showOpml || showSettings) return;
			const target = e.target as HTMLElement | null;
			if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (getCurrentHistoryState()?.layer === "overlay") return;

			if (e.key === "/") {
				e.preventDefault();
				searchInputRef.current?.focus();
				return;
			}
			if (isFullWidthView || articles.length === 0) return;

			const idx = articles.findIndex((a) => a.id === selectedArticleId);
			if (e.key === "j") {
				const next = articles[Math.min(articles.length - 1, idx + 1)];
				if (next) handleSelectArticle(next);
			} else if (e.key === "k") {
				const prev = articles[Math.max(0, idx <= 0 ? 0 : idx - 1)];
				if (prev) handleSelectArticle(prev);
			} else if (e.key === "m" && articleDetailQuery.data?.article) {
				handleToggleRead(articleDetailQuery.data.article);
			} else if (e.key === "s" && articleDetailQuery.data?.article) {
				handleToggleStar(articleDetailQuery.data.article);
			} else if (e.key === "x" && articleDetailQuery.data?.article) {
				handleToggleDislike(articleDetailQuery.data.article);
			} else if (e.key === "o" && articleDetailQuery.data?.article?.url) {
				window.open(articleDetailQuery.data.article.url, "_blank", "noopener,noreferrer");
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		isFullWidthView,
		articles,
		selectedArticleId,
		articleDetailQuery.data,
		handleSelectArticle,
		handleToggleRead,
		handleToggleStar,
		handleToggleDislike,
		mobileDrawerOpen,
		showAddFeed,
		editingFeed,
		editingFolder,
		showOpml,
		showSettings,
	]);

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

	const sidebarNode = (
		<Sidebar
			folders={foldersQuery.data?.folders ?? []}
			feeds={feedsQuery.data?.feeds ?? []}
			counts={counts}
			selection={selection}
			activeArticleFeedId={activeArticleFeedId}
			onSelect={navigateToSelection}
			onOpenAddFeed={() => openOverlay("add-feed")}
			onOpenOpml={() => openOverlay("opml")}
			onOpenSettings={() => settingsQuery.data && openOverlay("settings")}
			onEditFeed={(feed) => openOverlay("edit-feed", { feed })}
			onEditFolder={(folder) => openOverlay("edit-folder", { folder })}
			onRefreshAll={handleRefreshAll}
			isRefreshingAll={refreshProgress !== null}
			refreshProgress={refreshProgress}
			darkMode={darkMode}
			onToggleDarkMode={() => setDarkMode((v) => !v)}
		/>
	);

	return (
		<div className="flex h-full w-full overflow-hidden">
			{/* Desktop Sidebar */}
			<div className="hidden h-full md:block">{sidebarNode}</div>

			{/* Mobile Drawer Sidebar */}
			{mobileDrawerOpen && (
				<div className="fixed inset-0 z-40 flex md:hidden">
					<div className="relative z-10 h-full shadow-2xl">{sidebarNode}</div>
					<div className="flex-1 bg-black/45 backdrop-blur-[1px]" onClick={closeOverlay} />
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
					onOpenSettings={() => settingsQuery.data && openOverlay("settings")}
					onOpenMobileMenu={() => openOverlay("drawer")}
					onNotify={notify}
				/>
			) : (
				<div className="flex min-w-0 flex-1 overflow-hidden">
					{/* Article List: hidden on mobile when an article is open */}
					<div className={`${selectedArticleId ? "hidden md:flex" : "flex"} h-full w-full md:w-auto`}>
						<ArticleList
							title={listTitle}
							articles={articles}
							selectedId={selectedArticleId}
							onSelect={handleSelectArticle}
							isLoading={articlesQuery.isLoading}
							searchQuery={searchQuery}
							onSearchChange={setSearchQuery}
							searchInputRef={searchInputRef}
							scrollContainerRef={listScrollRef}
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
									? () => {
											if (
												confirm(
													"将跳过缓存重新拉取 RSS，并用 RSS 原生正文覆盖当前在列文章（保留已读与收藏状态），确认继续？",
												)
											) {
												resyncFeedMutation.mutate(selection.feedId);
											}
										}
									: undefined
							}
							isResyncing={resyncFeedMutation.isPending}
							newArticlesCount={newArticlesCount}
							isLoadingNewArticles={articlesQuery.isFetching}
							onLoadNewArticles={handleLoadNewArticles}
							onOpenMobileMenu={() => openOverlay("drawer")}
						/>
					</div>

					{/* Article Reader */}
					<div className={`${selectedArticleId ? "flex" : "hidden md:flex"} min-w-0 flex-1 overflow-hidden`}>
						{(() => {
							const currentIndex = articles.findIndex((a) => a.id === selectedArticleId);
							const hasPrev = currentIndex > 0;
							const hasNext = currentIndex >= 0 && currentIndex < articles.length - 1;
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
									onBack={handleBackToList}
									hasPrev={hasPrev}
									hasNext={hasNext}
									onPrev={() => hasPrev && handleSelectArticle(articles[currentIndex - 1])}
									onNext={() => hasNext && handleSelectArticle(articles[currentIndex + 1])}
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

			{/* Toast Banner */}
			{toast && (
				<div
					className={`fixed right-4 bottom-20 left-4 z-50 rounded-xl px-4 py-2.5 text-center text-xs font-medium text-white shadow-lg ring-1 ring-black/10 transition sm:right-6 sm:bottom-6 sm:left-auto sm:text-left ${
						toast.tone === "error" ? "bg-red-600" : "bg-stone-900 dark:bg-orange-600"
					}`}
				>
					{toast.msg}
				</div>
			)}
		</div>
	);
}
