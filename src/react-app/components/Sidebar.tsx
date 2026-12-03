import {
	Activity,
	AlertCircle,
	ChevronDown,
	ChevronRight,
	Download,
	Filter,
	Flame,
	Folder as FolderIcon,
	Inbox,
	Mail,
	Moon,
	Newspaper,
	Plus,
	RefreshCw,
	Rss,
	Settings,
	SlidersHorizontal,
	Sparkles,
	Star,
	Sun,
	Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Feed, Folder } from "../../shared/types";
import type { FeedCounts } from "../lib/api";
import type { NavSelection } from "../lib/navigation";

export type { NavSelection };

export interface RefreshAllProgress {
	completed: number;
	total: number;
	inserted: number;
	cancelling?: boolean;
}

interface SidebarProps {
	folders: Folder[];
	feeds: Feed[];
	counts: FeedCounts;
	selection: NavSelection;
	activeArticleFeedId?: string | null;
	onSelect: (sel: NavSelection) => void;
	onOpenAddFeed: () => void;
	onOpenOpml: () => void;
	onOpenSettings: () => void;
	onEditFeed: (feed: Feed) => void;
	onEditFolder: (folder: Folder) => void;
	onRefreshAll: () => void;
	isRefreshingAll: boolean;
	refreshProgress?: RefreshAllProgress | null;
	darkMode: boolean;
	onToggleDarkMode: () => void;
}

export function Sidebar({
	folders,
	feeds,
	counts,
	selection,
	activeArticleFeedId = null,
	onSelect,
	onOpenAddFeed,
	onOpenOpml,
	onOpenSettings,
	onEditFeed,
	onEditFolder,
	onRefreshAll,
	isRefreshingAll,
	refreshProgress = null,
	darkMode,
	onToggleDarkMode,
}: SidebarProps) {
	const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
	const feedsScrollRef = useRef<HTMLDivElement | null>(null);
	const feedItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const lastFocusedFeedIdRef = useRef<string | null>(null);

	const registerFeedItemRef = useCallback((feedId: string, el: HTMLDivElement | null) => {
		if (el) {
			feedItemRefs.current.set(feedId, el);
		} else {
			feedItemRefs.current.delete(feedId);
		}
	}, []);

	// Auto-expand the folder containing the currently-read article's feed
	useEffect(() => {
		if (!activeArticleFeedId) return;
		const feed = feeds.find((f) => f.id === activeArticleFeedId);
		if (!feed?.folder_id) return;
		const folderId = feed.folder_id;
		setCollapsedFolders((prev) => (prev[folderId] ? { ...prev, [folderId]: false } : prev));
	}, [activeArticleFeedId, feeds]);

	// Smoothly scroll the sidebar feed list to keep the currently-read article's feed in view
	useEffect(() => {
		if (!activeArticleFeedId) {
			lastFocusedFeedIdRef.current = null;
			return;
		}
		if (lastFocusedFeedIdRef.current === activeArticleFeedId) return;

		const scrollEl = feedsScrollRef.current;
		const itemEl = feedItemRefs.current.get(activeArticleFeedId);
		if (!scrollEl || !itemEl || scrollEl.clientHeight === 0) return;

		lastFocusedFeedIdRef.current = activeArticleFeedId;

		const containerRect = scrollEl.getBoundingClientRect();
		const itemRect = itemEl.getBoundingClientRect();
		const comfortPad = Math.min(48, containerRect.height * 0.15);
		const isComfortablyVisible =
			itemRect.top >= containerRect.top + comfortPad && itemRect.bottom <= containerRect.bottom - comfortPad;

		if (!isComfortablyVisible) {
			const itemOffsetTop = itemRect.top - containerRect.top + scrollEl.scrollTop;
			const targetTop = Math.max(0, itemOffsetTop - scrollEl.clientHeight / 2 + itemRect.height / 2);
			scrollEl.scrollTo({ top: targetTop, behavior: "smooth" });
		}
	}, [activeArticleFeedId, collapsedFolders, feeds]);

	const toggleFolder = (id: string) => {
		setCollapsedFolders((prev) => ({ ...prev, [id]: !prev[id] }));
	};

	const smartViews: Array<{
		id: "unread" | "all" | "high-score" | "starred" | "newsletters" | "digest" | "health";
		label: string;
		icon: typeof Inbox;
		count?: number;
		accent?: boolean;
	}> = [
		{ id: "unread", label: "全部未读", icon: Inbox, count: counts.unread },
		{ id: "high-score", label: "AI 精选 (4★+)", icon: Sparkles, count: counts.high_score_unread, accent: true },
		{ id: "digest", label: "每日简报", icon: Newspaper },
		{ id: "newsletters", label: "Newsletters", icon: Mail, count: counts.newsletter_unread },
		{ id: "starred", label: "星标收藏", icon: Star, count: counts.starred },
		{ id: "health", label: "信噪比体检", icon: Activity },
		{ id: "all", label: "全部文章", icon: Rss, count: counts.total },
	];

	const ungroupedFeeds = feeds.filter((f) => !f.folder_id);

	return (
		<aside className="flex h-full w-72 shrink-0 flex-col border-r border-stone-200/80 bg-stone-100 md:w-60 md:bg-stone-100/80 lg:w-64 dark:border-stone-800/80 dark:bg-stone-900 md:dark:bg-stone-900/90">
			{/* Top Brand Bar (fixed 56px datum height) */}
			<div className="safe-top shrink-0 border-b border-stone-200/80 dark:border-stone-800/80">
				<div className="flex h-14 items-center justify-between px-4">
					<div className="flex items-center gap-2.5">
						<img src="/icon.svg" alt="cf-rss" className="h-6 w-6 rounded-md shadow-xs" />
						<span className="text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">cf-rss</span>
					</div>
					<div className="flex items-center gap-1">
						<button
							type="button"
							onClick={onRefreshAll}
							disabled={Boolean(refreshProgress?.cancelling)}
							title={isRefreshingAll ? "点击取消剩余刷新" : "分批刷新全部 RSS 订阅源"}
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/80 hover:text-stone-900 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<RefreshCw className={`h-4 w-4 ${isRefreshingAll ? "animate-spin text-orange-500" : ""}`} />
						</button>
						<button
							type="button"
							onClick={onToggleDarkMode}
							title={darkMode ? "切换浅色模式" : "切换深色模式"}
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							{darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
						</button>
						<button
							type="button"
							onClick={onOpenAddFeed}
							title="添加订阅源"
							className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-500 text-white shadow-xs transition hover:bg-orange-600"
						>
							<Plus className="h-4 w-4" />
						</button>
					</div>
				</div>
				{refreshProgress && refreshProgress.total > 0 && (
					<div className="px-4 pb-2.5">
						<div className="mb-1 flex items-center justify-between text-[11px] text-stone-500 tabular-nums dark:text-stone-400">
							<span>
								{refreshProgress.cancelling
									? "正在取消…"
									: `刷新中 ${refreshProgress.completed}/${refreshProgress.total}`}
								{refreshProgress.inserted > 0 ? ` · +${refreshProgress.inserted}` : ""}
							</span>
							{!refreshProgress.cancelling && (
								<button
									type="button"
									onClick={onRefreshAll}
									className="text-orange-600 hover:underline dark:text-orange-400"
								>
									停止
								</button>
							)}
						</div>
						<div className="h-1 w-full overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800">
							<div
								className="h-full rounded-full bg-orange-500 transition-all duration-300"
								style={{
									width: `${Math.min(100, Math.max(4, Math.round((refreshProgress.completed / refreshProgress.total) * 100)))}%`,
								}}
							/>
						</div>
					</div>
				)}
			</div>

			{/* Navigation */}
			<nav className="flex min-h-0 flex-1 flex-col">
				{/* Fixed Smart Views */}
				<div className="shrink-0 border-b border-stone-200/70 px-3 py-3 dark:border-stone-800/80">
					<div className="space-y-0.5">
						{smartViews.map((item) => {
							const Icon = item.icon;
							const active = selection.kind === "view" && selection.view === item.id;
							return (
								<button
									key={item.id}
									type="button"
									onClick={() => onSelect({ kind: "view", view: item.id })}
									className={`flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left text-[13.5px] transition ${
										active
											? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
											: "text-stone-700 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-stone-800/80"
									}`}
								>
									<span className="flex min-w-0 items-center gap-2.5">
										<Icon className={`h-4 w-4 shrink-0 ${item.accent && !active ? "text-orange-500" : ""}`} />
										<span className="truncate">{item.label}</span>
									</span>
									{typeof item.count === "number" && item.count > 0 && (
										<span
											className={`shrink-0 text-right text-[11px] font-medium tabular-nums ${
												active ? "text-orange-600 dark:text-orange-300" : "text-stone-400 dark:text-stone-500"
											}`}
										>
											{item.count}
										</span>
									)}
								</button>
							);
						})}
					</div>
				</div>

				{/* Scrollable Feeds List */}
				<div ref={feedsScrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
					{/* Section Header */}
					<div className="mb-2 flex items-center justify-between px-2.5">
						<span className="text-[11px] font-semibold tracking-wider text-stone-400 uppercase dark:text-stone-500">
							订阅源
						</span>
						<span className="text-[11px] font-medium tabular-nums text-stone-400 dark:text-stone-500">
							{feeds.length}
						</span>
					</div>

					{/* Folders & Feeds */}
					<div className="space-y-1">
						{folders.map((folder) => {
							const folderFeeds = feeds.filter((f) => f.folder_id === folder.id);
							const isCollapsed = Boolean(collapsedFolders[folder.id]);
							const folderActive = selection.kind === "folder" && selection.folderId === folder.id;
							const isFastNewsFolder =
								folderFeeds.length > 0 &&
								folderFeeds.every((f) => f.fulltext_mode === "off" && f.ai_summary_enabled === 0);
							const isFilterFolder = folderFeeds.length > 0 && folderFeeds.every((f) => f.tier === "filter");

							return (
								<div key={folder.id}>
									<div
										className={`group flex h-8 items-center justify-between gap-2 rounded-lg px-2.5 text-[13.5px] transition ${
											folderActive
												? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
												: "text-stone-700 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-stone-800/80"
										}`}
									>
										<div className="flex min-w-0 flex-1 items-center gap-1.5">
											<button
												type="button"
												onClick={() => toggleFolder(folder.id)}
												aria-label={isCollapsed ? `展开 ${folder.name}` : `收起 ${folder.name}`}
												className="-ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-stone-400 transition hover:text-stone-700 dark:hover:text-stone-200"
											>
												{isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
											</button>
											<button
												type="button"
												onClick={() => onSelect({ kind: "folder", folderId: folder.id, name: folder.name })}
												className="flex min-w-0 flex-1 items-center gap-2 text-left"
											>
												<FolderIcon className="h-3.5 w-3.5 shrink-0 text-stone-400" />
												<span className="truncate">{folder.name}</span>
												{isFastNewsFolder && (
													<span title="快讯模式（已省流跳过自动全文与单篇摘要）" className="shrink-0">
														<Zap className="h-3 w-3 text-amber-500" />
													</span>
												)}
												{isFilterFolder && (
													<span title="仅看精选模式（仅 4★+ 或必看文章进主未读流）" className="shrink-0">
														<Filter className="h-3 w-3 text-stone-400" />
													</span>
												)}
											</button>
										</div>
										<div className="relative flex h-6 min-w-[24px] shrink-0 items-center justify-end gap-1">
											{(folder.unread_count ?? 0) > 0 && (
												<span
													className={`text-right text-[11px] font-medium tabular-nums transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0 ${
														folderActive ? "text-orange-600 dark:text-orange-300" : "text-stone-400 dark:text-stone-500"
													}`}
												>
													{folder.unread_count}
												</span>
											)}
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													onEditFolder(folder);
												}}
												title="分组批量策略（快讯/深度模式）"
												aria-label={`配置分组 ${folder.name}`}
												className="flex h-6 w-6 items-center justify-center rounded-md text-stone-400 transition hover:bg-stone-300/60 hover:text-stone-700 md:pointer-events-none md:absolute md:right-0 md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:focus-visible:pointer-events-auto md:focus-visible:opacity-100 dark:hover:bg-stone-700 dark:hover:text-stone-200"
											>
												<SlidersHorizontal className="h-3.5 w-3.5" />
											</button>
										</div>
									</div>

									{!isCollapsed && folderFeeds.length > 0 && (
										<div className="mt-0.5 ml-3.5 space-y-0.5 border-l border-stone-200/80 pl-2.5 dark:border-stone-800/80">
											{folderFeeds.map((feed) => (
												<FeedNavItem
													key={feed.id}
													feed={feed}
													nested
													active={selection.kind === "feed" && selection.feedId === feed.id}
													readingActive={activeArticleFeedId === feed.id}
													itemRef={(el) => registerFeedItemRef(feed.id, el)}
													onSelect={() => onSelect({ kind: "feed", feedId: feed.id, name: feed.title })}
													onEdit={() => onEditFeed(feed)}
												/>
											))}
										</div>
									)}
								</div>
							);
						})}

						{ungroupedFeeds.length > 0 && (
							<div className={`space-y-0.5 ${folders.length > 0 ? "pt-1.5" : ""}`}>
								{ungroupedFeeds.map((feed) => (
									<FeedNavItem
										key={feed.id}
										feed={feed}
										active={selection.kind === "feed" && selection.feedId === feed.id}
										readingActive={activeArticleFeedId === feed.id}
										itemRef={(el) => registerFeedItemRef(feed.id, el)}
										onSelect={() => onSelect({ kind: "feed", feedId: feed.id, name: feed.title })}
										onEdit={() => onEditFeed(feed)}
									/>
								))}
							</div>
						)}

						{feeds.length === 0 && (
							<div className="mt-3 rounded-xl border border-dashed border-stone-300/90 bg-white/50 p-4 text-center text-xs text-stone-500 dark:border-stone-700/80 dark:bg-stone-900/40 dark:text-stone-400">
								<p>还没有订阅源</p>
								<button
									type="button"
									onClick={onOpenAddFeed}
									className="mt-3 flex h-8 w-full items-center justify-center rounded-lg bg-orange-500 px-3 text-xs font-medium text-white transition hover:bg-orange-600"
								>
									+ 添加第一个 RSS 源
								</button>
							</div>
						)}
					</div>
				</div>
			</nav>

			{/* Bottom Utilities */}
			<div className="safe-bottom shrink-0 border-t border-stone-200/80 dark:border-stone-800/80">
				<div className="flex h-12 items-center justify-between gap-2 px-3">
					<button
						type="button"
						onClick={onOpenOpml}
						className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						<Download className="h-3.5 w-3.5" />
						<span>OPML</span>
					</button>
					<button
						type="button"
						onClick={onOpenSettings}
						className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						<Settings className="h-3.5 w-3.5" />
						<span>设置 & 邮件</span>
					</button>
				</div>
			</div>
		</aside>
	);
}

function FeedNavItem({
	feed,
	active,
	readingActive = false,
	nested = false,
	itemRef,
	onSelect,
	onEdit,
}: {
	feed: Feed;
	active: boolean;
	readingActive?: boolean;
	nested?: boolean;
	itemRef?: (el: HTMLDivElement | null) => void;
	onSelect: () => void;
	onEdit: () => void;
}) {
	const isHighlighted = active || readingActive;
	return (
		<div
			ref={itemRef}
			aria-current={active ? "page" : readingActive ? "true" : undefined}
			className={`group flex h-8 items-center justify-between gap-2 rounded-lg text-[13px] transition ${
				nested ? "px-2" : "px-2.5"
			} ${
				active
					? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
					: readingActive
						? "bg-orange-500/10 font-semibold text-orange-700 ring-1 ring-inset ring-orange-400/40 dark:bg-orange-500/18 dark:text-orange-300 dark:ring-orange-500/35"
						: "text-stone-600 hover:bg-stone-200/70 dark:text-stone-400 dark:hover:bg-stone-800/80"
			}`}
		>
			<button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
				<span className="flex h-4 w-4 shrink-0 items-center justify-center">
					{feed.type === "newsletter" ? (
						<Mail className="h-3.5 w-3.5 text-amber-500" />
					) : feed.icon_url ? (
						<img
							src={feed.icon_url}
							alt=""
							className="h-3.5 w-3.5 rounded-xs"
							onError={(e) => {
								e.currentTarget.style.display = "none";
							}}
						/>
					) : (
						<Rss className="h-3.5 w-3.5 text-stone-400" />
					)}
				</span>
				<span className={`truncate ${feed.is_paused ? "line-through opacity-60" : ""}`}>{feed.title}</span>
				{feed.tier === "core" && (
					<span title="核心必读源" className="shrink-0">
						<Flame className="h-3 w-3 text-orange-500" />
					</span>
				)}
				{feed.tier === "filter" && (
					<span title="仅看精选（仅 4★+ 或必看文章进入主未读流）" className="shrink-0">
						<Filter className="h-3 w-3 text-stone-400" />
					</span>
				)}
				{feed.error_count > 0 && (
					<span title={feed.last_error || "抓取异常"} className="shrink-0">
						<AlertCircle className="h-3.5 w-3.5 text-red-500" />
					</span>
				)}
			</button>

			<div className="relative flex h-6 min-w-[24px] shrink-0 items-center justify-end gap-1">
				{(feed.unread_count ?? 0) > 0 && (
					<span
						className={`text-right text-[11px] font-medium tabular-nums transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0 ${
							isHighlighted ? "text-orange-600 dark:text-orange-300" : "text-stone-400 dark:text-stone-500"
						}`}
					>
						{feed.unread_count}
					</span>
				)}
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onEdit();
					}}
					title="订阅源设置"
					aria-label={`编辑 ${feed.title}`}
					className="flex h-6 w-6 items-center justify-center rounded-md text-stone-400 transition hover:bg-stone-300/60 hover:text-stone-700 md:pointer-events-none md:absolute md:right-0 md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:focus-visible:pointer-events-auto md:focus-visible:opacity-100 dark:hover:bg-stone-700 dark:hover:text-stone-200"
				>
					<SlidersHorizontal className="h-3.5 w-3.5" />
				</button>
			</div>
		</div>
	);
}
