import { ArrowUp, CheckCheck, Filter, Languages, Mail, Menu, RefreshCw, RotateCcw, Search, Sparkles, Star } from "lucide-react";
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
	scrollContainerRef?: RefObject<HTMLDivElement | null>;
	unreadOnly: boolean;
	onToggleUnreadOnly: () => void;
	onMarkAllRead: () => void;
	onRefreshCurrent?: () => void;
	isRefreshing?: boolean;
	onResyncCurrent?: () => void;
	isResyncing?: boolean;
	newArticlesCount?: number;
	isLoadingNewArticles?: boolean;
	onLoadNewArticles?: () => void;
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
	scrollContainerRef,
	unreadOnly,
	onToggleUnreadOnly,
	onMarkAllRead,
	onRefreshCurrent,
	isRefreshing,
	onResyncCurrent,
	isResyncing,
	newArticlesCount = 0,
	isLoadingNewArticles = false,
	onLoadNewArticles,
	onOpenMobileMenu,
}: ArticleListProps) {
	return (
		<section className="flex h-full w-full flex-col border-r border-stone-200/80 bg-stone-50/90 md:w-80 lg:w-[360px] xl:w-[392px] dark:border-stone-800/80 dark:bg-stone-900/30">
			{/* Top Header Bar (fixed 56px datum height) */}
			<div className="safe-top shrink-0 border-b border-stone-200/80 bg-white/75 backdrop-blur-sm dark:border-stone-800/80 dark:bg-stone-950/60">
				<div className="flex h-14 items-center justify-between gap-2 px-4">
					<div className="flex min-w-0 items-center gap-2">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">{title}</h2>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={onToggleUnreadOnly}
							title={unreadOnly ? "显示全部文章" : "仅看未读"}
							className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
								unreadOnly
									? "bg-orange-500/15 text-orange-600 dark:bg-orange-500/20 dark:text-orange-400"
									: "text-stone-500 hover:bg-stone-200/70 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
							}`}
						>
							<Filter className="h-4 w-4" />
						</button>
						{onRefreshCurrent && (
							<button
								type="button"
								onClick={onRefreshCurrent}
								disabled={isRefreshing || isResyncing}
								title="刷新当前订阅源（拉取新文章）"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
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
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-orange-600 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-orange-400"
							>
								<RotateCcw className={`h-4 w-4 ${isResyncing ? "animate-spin text-orange-500" : ""}`} />
							</button>
						)}
						<button
							type="button"
							onClick={onMarkAllRead}
							title="全部标为已读"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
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
						type="search"
						value={searchQuery}
						onChange={(e) => onSearchChange(e.target.value)}
						placeholder="搜索标题、AI 摘要、正文预览"
						className="h-9 w-full rounded-lg border border-stone-200/90 bg-white pr-3 pl-9 text-base text-stone-800 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:ring-2 focus:ring-orange-500/15 sm:text-[13px] dark:border-stone-800 dark:bg-stone-900/90 dark:text-stone-100 dark:placeholder:text-stone-500 dark:focus:border-orange-500 dark:focus:ring-orange-500/20"
					/>
				</div>
			</div>

			{/* Non-disruptive New Articles Banner */}
			{newArticlesCount > 0 && onLoadNewArticles && (
				<div className="shrink-0 border-b border-orange-200/70 bg-orange-50/90 px-3 py-2 dark:border-orange-500/25 dark:bg-orange-950/35">
					<button
						type="button"
						onClick={onLoadNewArticles}
						disabled={isLoadingNewArticles}
						className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 disabled:opacity-60"
					>
						{isLoadingNewArticles ? (
							<RefreshCw className="h-3.5 w-3.5 animate-spin" />
						) : (
							<ArrowUp className="h-3.5 w-3.5" />
						)}
						<span>有 {newArticlesCount} 篇新文章，点击加载</span>
					</button>
				</div>
			)}

			{/* Inset Rounded Article Cards */}
			<div ref={scrollContainerRef} className="safe-bottom flex-1 overflow-y-auto p-2.5">
				{isLoading ? (
					<div className="space-y-2">
						{Array.from({ length: 6 }).map((_, i) => (
							<div
								key={i}
								className="animate-pulse space-y-2.5 rounded-xl border border-stone-200/60 bg-white/80 p-3.5 dark:border-stone-800/60 dark:bg-stone-900/40"
							>
								<div className="h-3 w-1/3 rounded bg-stone-200/90 dark:bg-stone-800" />
								<div className="h-4 w-5/6 rounded bg-stone-200/90 dark:bg-stone-800" />
								<div className="h-3 w-full rounded bg-stone-100 dark:bg-stone-800/60" />
							</div>
						))}
					</div>
				) : articles.length === 0 ? (
					<div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center text-stone-400">
						<Sparkles className="mb-3 h-8 w-8 opacity-40" />
						<p className="text-sm font-medium text-stone-500 dark:text-stone-400">暂无符合条件的文章</p>
						<p className="mt-1.5 text-xs leading-relaxed">试试切换筛选条件、添加订阅源或点击右上角刷新</p>
					</div>
				) : (
					<div className="space-y-2">
						{articles.map((article) => {
							const active = article.id === selectedId;
							const primaryTitle = article.title_zh || article.title;
							const secondaryTitle = article.title_zh && article.title_zh !== article.title ? article.title : null;

							return (
								<button
									key={article.id}
									type="button"
									onClick={() => onSelect(article)}
									className={`block w-full rounded-xl border p-3.5 text-left transition-all ${
										active
											? "border-orange-200/90 bg-orange-50/90 shadow-2xs dark:border-orange-500/35 dark:bg-orange-950/35"
											: "border-stone-200/60 bg-white/90 hover:border-stone-300/80 hover:bg-white dark:border-stone-800/70 dark:bg-stone-900/50 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/90"
									}`}
								>
									{/* Top Meta Row */}
									<div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-stone-500 dark:text-stone-400">
										<div className="flex min-w-0 items-center gap-1.5">
											{!article.is_read && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-500" />}
											{article.feed_type === "newsletter" && <Mail className="h-3 w-3 shrink-0 text-amber-500" />}
											<span className="truncate font-medium">{article.feed_title || "订阅源"}</span>
										</div>
										<div className="flex shrink-0 items-center gap-1.5 tabular-nums">
											{article.is_boosted && (
												<span
													title="命中必看规则"
													className="rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
												>
													必看
												</span>
											)}
											{article.feed_tier === "filter" &&
												!article.is_boosted &&
												(article.ai_score === null || article.ai_score < 4) && (
													<span
														title="来自「仅看精选」源，未达 4★ 已在主未读流静默"
														className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] leading-none font-medium text-stone-400 dark:bg-stone-800 dark:text-stone-500"
													>
														静默
													</span>
												)}
											{article.ai_score !== null && (
												<span
													className={`rounded-md px-1.5 py-0.5 text-[10px] leading-none font-semibold ${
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
											<span className="text-stone-400 dark:text-stone-500">
												{formatRelativeTime(article.published_at)}
											</span>
										</div>
									</div>

									{/* Title */}
									<h3
										className={`line-clamp-2 text-[14px] leading-[1.45] tracking-[-0.005em] ${
											article.is_read
												? "font-normal text-stone-600 dark:text-stone-400"
												: "font-semibold text-stone-900 dark:text-stone-100"
										}`}
									>
										{primaryTitle}
									</h3>

									{secondaryTitle && (
										<p className="mt-1 line-clamp-1 text-[11.5px] leading-snug text-stone-400 dark:text-stone-500">
											{secondaryTitle}
										</p>
									)}

									{/* AI TL;DR or Excerpt */}
									<p className="mt-2 line-clamp-2 text-[12.5px] leading-[1.55] text-stone-500 dark:text-stone-400">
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
						})}
					</div>
				)}
			</div>
		</section>
	);
}
