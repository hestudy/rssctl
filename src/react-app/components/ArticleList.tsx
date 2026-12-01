import { CheckCheck, Filter, Languages, Mail, Menu, RefreshCw, Search, Sparkles, Star } from "lucide-react";
import type { RefObject } from "react";
import type { ArticleSummary } from "../../shared/types";
import { formatRelativeTime } from "../lib/api";

interface ArticleListProps {
	title: string;
	articles: ArticleSummary[];
	selectedId: string | null;
	onSelect: (article: ArticleSummary) => void;
	isLoading: boolean;
	searchQuery: string;
	onSearchChange: (q: string) => void;
	searchInputRef: RefObject<HTMLInputElement | null>;
	unreadOnly: boolean;
	onToggleUnreadOnly: () => void;
	onMarkAllRead: () => void;
	onRefreshCurrent?: () => void;
	isRefreshing?: boolean;
	onOpenMobileMenu: () => void;
}

export function ArticleList({
	title,
	articles,
	selectedId,
	onSelect,
	isLoading,
	searchQuery,
	onSearchChange,
	searchInputRef,
	unreadOnly,
	onToggleUnreadOnly,
	onMarkAllRead,
	onRefreshCurrent,
	isRefreshing,
	onOpenMobileMenu,
}: ArticleListProps) {
	return (
		<section className="flex h-full w-full flex-col border-r border-stone-200 bg-white md:w-88 lg:w-96 dark:border-stone-800 dark:bg-stone-950">
			{/* Header */}
			<div className="safe-top border-b border-stone-200 px-3.5 py-2.5 dark:border-stone-800">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="rounded-lg p-1.5 text-stone-500 hover:bg-stone-100 md:hidden dark:hover:bg-stone-800"
						>
							<Menu className="h-5 w-5" />
						</button>
						<h2 className="truncate text-sm font-bold text-stone-900 dark:text-stone-100">{title}</h2>
					</div>
					<div className="flex items-center gap-1">
						<button
							type="button"
							onClick={onToggleUnreadOnly}
							title={unreadOnly ? "显示全部文章" : "仅看未读"}
							className={`rounded-lg p-2 text-xs transition md:p-1.5 ${
								unreadOnly
									? "bg-orange-500/15 text-orange-600 dark:text-orange-400"
									: "text-stone-500 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-stone-800"
							}`}
						>
							<Filter className="h-4 w-4" />
						</button>
						{onRefreshCurrent && (
							<button
								type="button"
								onClick={onRefreshCurrent}
								disabled={isRefreshing}
								title="刷新当前订阅源"
								className="rounded-lg p-2 text-stone-500 transition hover:bg-stone-100 disabled:opacity-50 md:p-1.5 dark:text-stone-400 dark:hover:bg-stone-800"
							>
								<RefreshCw className={`h-4 w-4 ${isRefreshing ? "animate-spin text-orange-500" : ""}`} />
							</button>
						)}
						<button
							type="button"
							onClick={onMarkAllRead}
							title="全部标为已读"
							className="rounded-lg p-2 text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 md:p-1.5 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<CheckCheck className="h-4 w-4" />
						</button>
					</div>
				</div>

				{/* FTS5 Search Input (16px on mobile to prevent iOS Safari auto-zoom) */}
				<div className="relative mt-2">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-stone-400" />
					<input
						ref={searchInputRef}
						type="search"
						value={searchQuery}
						onChange={(e) => onSearchChange(e.target.value)}
						placeholder="搜索标题、AI 摘要、正文预览"
						className="w-full rounded-lg border border-stone-200 bg-stone-50 py-2 pr-3 pl-8 text-base text-stone-800 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:bg-white sm:py-1.5 sm:text-xs dark:border-stone-800 dark:bg-stone-900 dark:text-stone-100 dark:focus:border-orange-500"
					/>
				</div>
			</div>

			{/* Article Cards */}
			<div className="safe-bottom flex-1 overflow-y-auto divide-y divide-stone-100 dark:divide-stone-800/80">
				{isLoading ? (
					<div className="space-y-3 p-4">
						{Array.from({ length: 6 }).map((_, i) => (
							<div key={i} className="animate-pulse space-y-2">
								<div className="h-3 w-1/3 rounded bg-stone-200 dark:bg-stone-800" />
								<div className="h-4 w-5/6 rounded bg-stone-200 dark:bg-stone-800" />
								<div className="h-3 w-full rounded bg-stone-100 dark:bg-stone-900" />
							</div>
						))}
					</div>
				) : articles.length === 0 ? (
					<div className="flex h-full flex-col items-center justify-center px-6 text-center text-stone-400">
						<Sparkles className="mb-2 h-8 w-8 opacity-40" />
						<p className="text-sm font-medium">暂无符合条件的文章</p>
						<p className="mt-1 text-xs">试试切换筛选条件、添加订阅源或点击右上角刷新</p>
					</div>
				) : (
					articles.map((article) => {
						const active = article.id === selectedId;
						const primaryTitle = article.title_zh || article.title;
						const secondaryTitle = article.title_zh && article.title_zh !== article.title ? article.title : null;

						return (
							<button
								key={article.id}
								type="button"
								onClick={() => onSelect(article)}
								className={`block w-full px-3.5 py-3 text-left transition ${
									active
										? "bg-orange-50/90 dark:bg-orange-950/30"
										: "hover:bg-stone-50 dark:hover:bg-stone-900/60"
								}`}
							>
								{/* Top Meta Row */}
								<div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-stone-500 dark:text-stone-400">
									<div className="flex min-w-0 items-center gap-1.5">
										{!article.is_read && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-500" />}
										{article.feed_type === "newsletter" && <Mail className="h-3 w-3 shrink-0 text-amber-500" />}
										<span className="truncate font-medium">{article.feed_title || "订阅源"}</span>
									</div>
									<div className="flex shrink-0 items-center gap-1.5">
										{article.ai_score !== null && (
											<span
												className={`rounded px-1.5 py-0.2 font-semibold ${
													article.ai_score >= 4
														? "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
														: "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400"
												}`}
											>
												{article.ai_score}★
											</span>
										)}
										{article.has_translation && (
											<span title="已缓存双语译文">
												<Languages className="h-3 w-3 text-sky-500" />
											</span>
										)}
										{article.is_starred && <Star className="h-3 w-3 fill-amber-400 text-amber-400" />}
										<span>{formatRelativeTime(article.published_at)}</span>
									</div>
								</div>

								{/* Title */}
								<h3
									className={`line-clamp-2 text-[14px] leading-snug ${
										article.is_read
											? "font-normal text-stone-600 dark:text-stone-400"
											: "font-semibold text-stone-900 dark:text-stone-100"
									}`}
								>
									{primaryTitle}
								</h3>

								{secondaryTitle && (
									<p className="mt-0.5 line-clamp-1 text-[11px] text-stone-400 dark:text-stone-500">{secondaryTitle}</p>
								)}

								{/* AI TL;DR or Excerpt */}
								<p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-stone-500 dark:text-stone-400">
									{article.ai_tldr ? (
										<>
											<span className="mr-1 font-medium text-orange-600 dark:text-orange-400">AI:</span>
											{article.ai_tldr}
										</>
									) : (
										article.excerpt || "点击阅读正文…"
									)}
								</p>
							</button>
						);
					})
				)}
			</div>
		</section>
	);
}
