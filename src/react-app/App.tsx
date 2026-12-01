import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArticleDetail, ArticleSummary, Feed, Folder } from "../shared/types";
import { ArticleList } from "./components/ArticleList";
import { ArticleReader } from "./components/ArticleReader";
import { DigestView } from "./components/DigestView";
import { AddFeedModal, EditFeedModal, FolderPolicyModal, OpmlModal, SettingsModal } from "./components/Modals";
import { type NavSelection, Sidebar } from "./components/Sidebar";
import { api } from "./lib/api";

export function App() {
	const queryClient = useQueryClient();
	const searchInputRef = useRef<HTMLInputElement | null>(null);

	const [selection, setSelection] = useState<NavSelection>({ kind: "view", view: "unread" });
	const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [unreadOnly, setUnreadOnly] = useState(false);
	const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

	const [showAddFeed, setShowAddFeed] = useState(false);
	const [editingFeed, setEditingFeed] = useState<Feed | null>(null);
	const [editingFolder, setEditingFolder] = useState<Folder | null>(null);
	const [showOpml, setShowOpml] = useState(false);
	const [showSettings, setShowSettings] = useState(false);

	const [toast, setToast] = useState<{ msg: string; tone: "info" | "error" } | null>(null);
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

	const notify = useCallback((msg: string, tone: "info" | "error" = "info") => {
		setToast({ msg, tone });
		setTimeout(() => {
			setToast((prev) => (prev?.msg === msg ? null : prev));
		}, 3500);
	}, []);

	const foldersQuery = useQuery({ queryKey: ["folders"], queryFn: api.getFolders });
	const feedsQuery = useQuery({ queryKey: ["feeds"], queryFn: api.getFeeds });
	const settingsQuery = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });

	const isDigestMode = selection.kind === "view" && selection.view === "digest";

	const articlesQuery = useQuery({
		queryKey: ["articles", selection, searchQuery, unreadOnly],
		enabled: !isDigestMode,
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
		enabled: Boolean(selectedArticleId) && !isDigestMode,
		queryFn: () => api.getArticle(selectedArticleId!),
	});

	const digestsQuery = useQuery({
		queryKey: ["digests"],
		enabled: isDigestMode,
		queryFn: api.getDigests,
	});

	const invalidateAll = useCallback(() => {
		queryClient.invalidateQueries({ queryKey: ["folders"] });
		queryClient.invalidateQueries({ queryKey: ["feeds"] });
		queryClient.invalidateQueries({ queryKey: ["articles"] });
		if (selectedArticleId) {
			queryClient.invalidateQueries({ queryKey: ["article", selectedArticleId] });
		}
	}, [queryClient, selectedArticleId]);

	const refreshAllMutation = useMutation({
		mutationFn: () => api.refreshAllFeeds(true),
		onSuccess: (data) => {
			const inserted = data.results.reduce((sum, r) => sum + r.insertedCount, 0);
			notify(`已刷新 ${data.results.length} 个订阅源，新增 ${inserted} 篇文章`);
			invalidateAll();
		},
		onError: (err) => notify(err instanceof Error ? err.message : "刷新失败", "error"),
	});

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
			setSelectedArticleId(article.id);
			if (!article.is_read) {
				await api.updateArticle(article.id, { is_read: true }).catch(() => {});
				queryClient.invalidateQueries({ queryKey: ["feeds"] });
				queryClient.invalidateQueries({ queryKey: ["folders"] });
				queryClient.invalidateQueries({ queryKey: ["articles"] });
			}
		},
		[queryClient],
	);

	const handleToggleRead = useCallback(
		async (article: ArticleDetail) => {
			await api.updateArticle(article.id, { is_read: !article.is_read });
			invalidateAll();
		},
		[invalidateAll],
	);

	const handleToggleStar = useCallback(
		async (article: ArticleDetail) => {
			await api.updateArticle(article.id, { is_starred: !article.is_starred });
			notify(!article.is_starred ? "已加入星标收藏" : "已取消收藏");
			invalidateAll();
		},
		[invalidateAll, notify],
	);

	const handleMarkAllRead = useCallback(async () => {
		await api.markAllRead({
			feedId: selection.kind === "feed" ? selection.feedId : undefined,
			folderId: selection.kind === "folder" ? selection.folderId : undefined,
			view: selection.kind === "view" ? selection.view : undefined,
		});
		notify("已全部标记为已读");
		invalidateAll();
	}, [selection, invalidateAll, notify]);

	const articles = articlesQuery.data?.articles ?? [];

	// Keyboard shortcuts: j/k navigate, m read, s star, o open original, / search
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
			if (e.metaKey || e.ctrlKey || e.altKey) return;

			if (e.key === "/") {
				e.preventDefault();
				searchInputRef.current?.focus();
				return;
			}
			if (isDigestMode || articles.length === 0) return;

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
			} else if (e.key === "o" && articleDetailQuery.data?.article?.url) {
				window.open(articleDetailQuery.data.article.url, "_blank", "noopener,noreferrer");
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [isDigestMode, articles, selectedArticleId, articleDetailQuery.data, handleSelectArticle, handleToggleRead, handleToggleStar]);

	const listTitle = useMemo(() => {
		if (selection.kind === "feed" || selection.kind === "folder") return selection.name;
		const map: Record<string, string> = {
			unread: "全部未读",
			all: "全部文章",
			"high-score": "AI 精选 (4★+)",
			starred: "星标收藏",
			newsletters: "Newsletters",
			digest: "每日简报",
		};
		return map[selection.view] || "全部文章";
	}, [selection]);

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
			onSelect={(sel) => {
				setSelection(sel);
				setSelectedArticleId(null);
				setMobileDrawerOpen(false);
			}}
			onOpenAddFeed={() => setShowAddFeed(true)}
			onOpenOpml={() => setShowOpml(true)}
			onOpenSettings={() => setShowSettings(true)}
			onEditFeed={(feed) => setEditingFeed(feed)}
			onEditFolder={(folder) => setEditingFolder(folder)}
			onRefreshAll={() => refreshAllMutation.mutate()}
			isRefreshingAll={refreshAllMutation.isPending}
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
					<div className="flex-1 bg-black/45 backdrop-blur-[1px]" onClick={() => setMobileDrawerOpen(false)} />
				</div>
			)}

			{/* Main Content Area */}
			{isDigestMode ? (
				<DigestView
					digests={digestsQuery.data?.digests ?? []}
					isLoading={digestsQuery.isLoading}
					isGenerating={generateDigestMutation.isPending}
					onGenerate={() => generateDigestMutation.mutate()}
					onOpenMobileMenu={() => setMobileDrawerOpen(true)}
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
							unreadOnly={unreadOnly}
							onToggleUnreadOnly={() => setUnreadOnly((v) => !v)}
							onMarkAllRead={handleMarkAllRead}
							onRefreshCurrent={
								selection.kind === "feed" ? () => refreshSingleMutation.mutate(selection.feedId) : undefined
							}
							isRefreshing={refreshSingleMutation.isPending}
							onOpenMobileMenu={() => setMobileDrawerOpen(true)}
						/>
					</div>

					{/* Article Reader */}
					<div className={`${selectedArticleId ? "flex" : "hidden md:flex"} min-w-0 flex-1 overflow-hidden`}>
						{(() => {
							const currentIndex = articles.findIndex((a) => a.id === selectedArticleId);
							const hasPrev = currentIndex > 0;
							const hasNext = currentIndex >= 0 && currentIndex < articles.length - 1;
							return (
								<ArticleReader
									article={articleDetailQuery.data?.article ?? null}
									isLoading={articleDetailQuery.isLoading && Boolean(selectedArticleId)}
									onBack={() => setSelectedArticleId(null)}
									hasPrev={hasPrev}
									hasNext={hasNext}
									onPrev={() => hasPrev && handleSelectArticle(articles[currentIndex - 1])}
									onNext={() => hasNext && handleSelectArticle(articles[currentIndex + 1])}
									onToggleRead={handleToggleRead}
									onToggleStar={handleToggleStar}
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
					onClose={() => setShowAddFeed(false)}
					onCreated={invalidateAll}
					onNotify={notify}
				/>
			)}
			{editingFeed && (
				<EditFeedModal
					feed={editingFeed}
					folders={foldersQuery.data?.folders ?? []}
					onClose={() => setEditingFeed(null)}
					onUpdated={invalidateAll}
					onNotify={notify}
				/>
			)}
			{editingFolder && (
				<FolderPolicyModal
					folder={editingFolder}
					feeds={(feedsQuery.data?.feeds ?? []).filter((f) => f.folder_id === editingFolder.id)}
					onClose={() => setEditingFolder(null)}
					onUpdated={invalidateAll}
					onNotify={notify}
				/>
			)}
			{showOpml && (
				<OpmlModal onClose={() => setShowOpml(false)} onImported={invalidateAll} onNotify={notify} />
			)}
			{showSettings && settingsQuery.data && (
				<SettingsModal
					settings={settingsQuery.data.settings}
					dailyAiUsage={settingsQuery.data.dailyAiUsage}
					capabilities={settingsQuery.data.capabilities}
					onClose={() => setShowSettings(false)}
					onSaved={() => queryClient.invalidateQueries({ queryKey: ["settings"] })}
					onNewsletterSimulated={() => {
						invalidateAll();
						setSelection({ kind: "view", view: "newsletters" });
						setShowSettings(false);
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
