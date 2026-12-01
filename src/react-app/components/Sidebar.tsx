import {
	AlertCircle,
	ChevronDown,
	ChevronRight,
	Download,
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
} from "lucide-react";
import { useState } from "react";
import type { Feed, Folder } from "../../shared/types";
import type { FeedCounts } from "../lib/api";

export type NavSelection =
	| { kind: "view"; view: "unread" | "all" | "high-score" | "starred" | "newsletters" | "digest" }
	| { kind: "folder"; folderId: string; name: string }
	| { kind: "feed"; feedId: string; name: string };

interface SidebarProps {
	folders: Folder[];
	feeds: Feed[];
	counts: FeedCounts;
	selection: NavSelection;
	onSelect: (sel: NavSelection) => void;
	onOpenAddFeed: () => void;
	onOpenOpml: () => void;
	onOpenSettings: () => void;
	onEditFeed: (feed: Feed) => void;
	onRefreshAll: () => void;
	isRefreshingAll: boolean;
	darkMode: boolean;
	onToggleDarkMode: () => void;
}

export function Sidebar({
	folders,
	feeds,
	counts,
	selection,
	onSelect,
	onOpenAddFeed,
	onOpenOpml,
	onOpenSettings,
	onEditFeed,
	onRefreshAll,
	isRefreshingAll,
	darkMode,
	onToggleDarkMode,
}: SidebarProps) {
	const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});

	const toggleFolder = (id: string) => {
		setCollapsedFolders((prev) => ({ ...prev, [id]: !prev[id] }));
	};

	const smartViews: Array<{
		id: "unread" | "all" | "high-score" | "starred" | "newsletters" | "digest";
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
		{ id: "all", label: "全部文章", icon: Rss, count: counts.total },
	];

	const ungroupedFeeds = feeds.filter((f) => !f.folder_id);

	return (
		<aside className="flex h-full w-72 shrink-0 flex-col border-r border-stone-200 bg-stone-100/95 md:w-64 md:bg-stone-100/70 dark:border-stone-800 dark:bg-stone-900/95 md:dark:bg-stone-900/80">
			{/* Top Brand Bar */}
			<div className="safe-top flex items-center justify-between border-b border-stone-200 px-3.5 py-3 dark:border-stone-800">
				<div className="flex items-center gap-2">
					<img src="/icon.svg" alt="cf-rss" className="h-6 w-6 rounded-md shadow-xs" />
					<span className="text-sm font-bold tracking-tight text-stone-900 dark:text-stone-100">cf-rss</span>
				</div>
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={onRefreshAll}
						disabled={isRefreshingAll}
						title="刷新全部订阅源"
						className="rounded-lg p-1.5 text-stone-500 transition hover:bg-stone-200/80 hover:text-stone-900 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						<RefreshCw className={`h-4 w-4 ${isRefreshingAll ? "animate-spin text-orange-500" : ""}`} />
					</button>
					<button
						type="button"
						onClick={onToggleDarkMode}
						title={darkMode ? "切换浅色模式" : "切换深色模式"}
						className="rounded-lg p-1.5 text-stone-500 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						{darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
					</button>
					<button
						type="button"
						onClick={onOpenAddFeed}
						title="添加订阅源"
						className="rounded-lg bg-orange-500 p-1.5 text-white shadow-xs transition hover:bg-orange-600"
					>
						<Plus className="h-4 w-4" />
					</button>
				</div>
			</div>

			{/* Scrollable Navigation */}
			<nav className="flex-1 overflow-y-auto px-2 py-2.5">
				{/* Smart Views */}
				<div className="space-y-0.5">
					{smartViews.map((item) => {
						const Icon = item.icon;
						const active = selection.kind === "view" && selection.view === item.id;
						return (
							<button
								key={item.id}
								type="button"
								onClick={() => onSelect({ kind: "view", view: item.id })}
								className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition ${
									active
										? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
										: "text-stone-700 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-stone-800/80"
								}`}
							>
								<span className="flex items-center gap-2 truncate">
									<Icon className={`h-4 w-4 shrink-0 ${item.accent && !active ? "text-orange-500" : ""}`} />
									<span className="truncate">{item.label}</span>
								</span>
								{typeof item.count === "number" && item.count > 0 && (
									<span className="ml-2 rounded-full bg-stone-200/80 px-1.5 py-0.5 text-[11px] font-medium text-stone-600 dark:bg-stone-800 dark:text-stone-300">
										{item.count}
									</span>
								)}
							</button>
						);
					})}
				</div>

				{/* Divider */}
				<div className="my-3 border-t border-stone-200/80 dark:border-stone-800" />

				{/* Folders & Feeds */}
				<div className="mb-1.5 flex items-center justify-between px-2.5">
					<span className="text-[11px] font-semibold tracking-wider text-stone-400 uppercase">订阅源 ({feeds.length})</span>
				</div>

				<div className="space-y-1">
					{folders.map((folder) => {
						const folderFeeds = feeds.filter((f) => f.folder_id === folder.id);
						const isCollapsed = Boolean(collapsedFolders[folder.id]);
						const folderActive = selection.kind === "folder" && selection.folderId === folder.id;

						return (
							<div key={folder.id}>
								<div
									className={`group flex items-center justify-between rounded-lg px-1.5 py-1 text-sm transition ${
										folderActive
											? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
											: "text-stone-700 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-stone-800/80"
									}`}
								>
									<button
										type="button"
										onClick={() => toggleFolder(folder.id)}
										className="rounded p-0.5 text-stone-400 hover:text-stone-700 dark:hover:text-stone-200"
									>
										{isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
									</button>
									<button
										type="button"
										onClick={() => onSelect({ kind: "folder", folderId: folder.id, name: folder.name })}
										className="flex flex-1 items-center gap-1.5 truncate py-0.5 text-left"
									>
										<FolderIcon className="h-3.5 w-3.5 shrink-0 text-stone-400" />
										<span className="truncate">{folder.name}</span>
									</button>
									{(folder.unread_count ?? 0) > 0 && (
										<span className="mr-1 text-[11px] font-medium text-stone-500 dark:text-stone-400">
											{folder.unread_count}
										</span>
									)}
								</div>

								{!isCollapsed && folderFeeds.length > 0 && (
									<div className="mt-0.5 space-y-0.5 pl-4">
										{folderFeeds.map((feed) => (
											<FeedNavItem
												key={feed.id}
												feed={feed}
												active={selection.kind === "feed" && selection.feedId === feed.id}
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
						<div className="space-y-0.5 pt-1">
							{ungroupedFeeds.map((feed) => (
								<FeedNavItem
									key={feed.id}
									feed={feed}
									active={selection.kind === "feed" && selection.feedId === feed.id}
									onSelect={() => onSelect({ kind: "feed", feedId: feed.id, name: feed.title })}
									onEdit={() => onEditFeed(feed)}
								/>
							))}
						</div>
					)}

					{feeds.length === 0 && (
						<div className="mx-2 mt-4 rounded-xl border border-dashed border-stone-300 p-3 text-center text-xs text-stone-500 dark:border-stone-700 dark:text-stone-400">
							还没有订阅源
							<button
								type="button"
								onClick={onOpenAddFeed}
								className="mt-2 block w-full rounded-lg bg-orange-500 px-2.5 py-1.5 font-medium text-white hover:bg-orange-600"
							>
								+ 添加第一个 RSS 源
							</button>
						</div>
					)}
				</div>
			</nav>

			{/* Bottom Utilities */}
			<div className="safe-bottom flex items-center justify-between border-t border-stone-200 px-2.5 py-2 dark:border-stone-800">
				<button
					type="button"
					onClick={onOpenOpml}
					className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
				>
					<Download className="h-3.5 w-3.5" />
					OPML
				</button>
				<button
					type="button"
					onClick={onOpenSettings}
					className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-200/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
				>
					<Settings className="h-3.5 w-3.5" />
					设置 & 邮件
				</button>
			</div>
		</aside>
	);
}

function FeedNavItem({
	feed,
	active,
	onSelect,
	onEdit,
}: {
	feed: Feed;
	active: boolean;
	onSelect: () => void;
	onEdit: () => void;
}) {
	return (
		<div
			className={`group flex items-center justify-between rounded-lg px-2 py-1 text-[13px] transition ${
				active
					? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
					: "text-stone-600 hover:bg-stone-200/70 dark:text-stone-400 dark:hover:bg-stone-800/80"
			}`}
		>
			<button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2 text-left">
				{feed.type === "newsletter" ? (
					<Mail className="h-3.5 w-3.5 shrink-0 text-amber-500" />
				) : feed.icon_url ? (
					<img
						src={feed.icon_url}
						alt=""
						className="h-3.5 w-3.5 shrink-0 rounded-xs"
						onError={(e) => {
							e.currentTarget.style.display = "none";
						}}
					/>
				) : (
					<Rss className="h-3.5 w-3.5 shrink-0 text-stone-400" />
				)}
				<span className={`truncate ${feed.is_paused ? "line-through opacity-60" : ""}`}>{feed.title}</span>
				{feed.error_count > 0 && (
					<span title={feed.last_error || "抓取异常"}>
						<AlertCircle className="h-3 w-3 shrink-0 text-red-500" />
					</span>
				)}
			</button>

			<div className="ml-1 flex items-center gap-1">
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onEdit();
					}}
					title="订阅源设置"
					aria-label={`编辑 ${feed.title}`}
					className="rounded p-1 text-stone-400 opacity-75 transition hover:bg-stone-300/60 hover:text-stone-700 md:p-0.5 md:opacity-0 md:group-hover:opacity-100 dark:hover:bg-stone-700 dark:hover:text-stone-200"
				>
					<SlidersHorizontal className="h-3.5 w-3.5 md:h-3 md:w-3" />
				</button>
				{(feed.unread_count ?? 0) > 0 && (
					<span className="text-[11px] font-medium text-stone-500 dark:text-stone-400">{feed.unread_count}</span>
				)}
			</div>
		</div>
	);
}
