import {
	Activity,
	AlertTriangle,
	Check,
	Filter,
	Flame,
	Loader2,
	Menu,
	Pause,
	Play,
	RefreshCw,
	Sparkles,
	Star,
	ThumbsDown,
	Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { FeedHealthItem, FeedHealthResponse, FeedTier, ProfileEvolutionSuggestion } from "../../shared/types";
import { api } from "../lib/api";

interface FeedHealthViewProps {
	report: FeedHealthResponse | undefined;
	days: number;
	onChangeDays: (days: number) => void;
	isLoading: boolean;
	isFetching: boolean;
	onRefresh: () => void;
	onFeedMutated: () => void;
	onOpenFeed: (feedId: string, title: string) => void;
	onOpenSettings: () => void;
	onOpenMobileMenu: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}

type FilterTab = "all" | "actionable" | "healthy" | "errors";
type SortKey = "priority" | "volume" | "open_rate" | "avg_score";

const TIER_OPTIONS: Array<{ value: FeedTier; label: string }> = [
	{ value: "core", label: "核心" },
	{ value: "normal", label: "普通" },
	{ value: "filter", label: "仅精选" },
];

export function FeedHealthView({
	report,
	days,
	onChangeDays,
	isLoading,
	isFetching,
	onRefresh,
	onFeedMutated,
	onOpenFeed,
	onOpenSettings,
	onOpenMobileMenu,
	onNotify,
}: FeedHealthViewProps) {
	const [tab, setTab] = useState<FilterTab>("all");
	const [sortKey, setSortKey] = useState<SortKey>("priority");
	const [busyFeedId, setBusyFeedId] = useState<string | null>(null);
	const [evolving, setEvolving] = useState(false);
	const [suggestion, setSuggestion] = useState<ProfileEvolutionSuggestion | null>(null);
	const [adopting, setAdopting] = useState(false);

	const filteredFeeds = useMemo(() => {
		const list = report?.feeds ?? [];
		const matched = list.filter((item) => {
			if (tab === "actionable") {
				return item.recommendation === "suggest_filter" || item.recommendation === "suggest_unsubscribe";
			}
			if (tab === "healthy") {
				return item.recommendation === "healthy";
			}
			if (tab === "errors") {
				return item.error_count > 0;
			}
			return true;
		});

		const sorted = [...matched];
		if (sortKey === "volume") {
			sorted.sort((a, b) => b.article_count - a.article_count);
		} else if (sortKey === "open_rate") {
			sorted.sort((a, b) => a.open_rate - b.open_rate || b.article_count - a.article_count);
		} else if (sortKey === "avg_score") {
			sorted.sort((a, b) => (b.avg_score ?? -1) - (a.avg_score ?? -1));
		}
		return sorted;
	}, [report?.feeds, tab, sortKey]);

	const handleChangeTier = async (feed: FeedHealthItem, tier: FeedTier) => {
		if (feed.tier === tier) return;
		setBusyFeedId(feed.feed_id);
		try {
			await api.updateFeed(feed.feed_id, { tier });
			const label = tier === "core" ? "核心必读" : tier === "filter" ? "仅看精选" : "普通订阅";
			onNotify(`「${feed.title}」已切换为${label}`);
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "切换分层失败", "error");
		} finally {
			setBusyFeedId(null);
		}
	};

	const handleTogglePause = async (feed: FeedHealthItem) => {
		setBusyFeedId(feed.feed_id);
		try {
			const nextPaused = feed.is_paused !== 1;
			await api.updateFeed(feed.feed_id, { is_paused: nextPaused });
			onNotify(nextPaused ? `已暂停「${feed.title}」` : `已恢复「${feed.title}」`);
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "操作失败", "error");
		} finally {
			setBusyFeedId(null);
		}
	};

	const handleDeleteFeed = async (feed: FeedHealthItem) => {
		if (!confirm(`确定取消订阅「${feed.title}」并删除其全部文章？`)) return;
		setBusyFeedId(feed.feed_id);
		try {
			await api.deleteFeed(feed.feed_id);
			onNotify(`已取消订阅「${feed.title}」`);
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "取消订阅失败", "error");
		} finally {
			setBusyFeedId(null);
		}
	};

	const handleEvolveProfile = async () => {
		setEvolving(true);
		try {
			const { suggestion: next } = await api.evolveProfile();
			setSuggestion(next);
			onNotify("已生成兴趣画像优化建议，请预览确认");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "提炼兴趣画像失败", "error");
		} finally {
			setEvolving(false);
		}
	};

	const handleAdoptSuggestion = async () => {
		if (!suggestion) return;
		setAdopting(true);
		try {
			await api.updateSettings({
				interest_topics: suggestion.suggested_interest_topics,
				avoid_topics: suggestion.suggested_avoid_topics,
			});
			setSuggestion(null);
			onNotify("已采纳新的个人兴趣画像，将用于后续 AI 打分");
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "保存兴趣画像失败", "error");
		} finally {
			setAdopting(false);
		}
	};

	const summary = report?.summary;

	return (
		<main className="flex min-w-0 flex-1 flex-col bg-stone-50/70 dark:bg-stone-950">
			{/* Header Bar (56px datum) */}
			<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/85 backdrop-blur-sm dark:border-stone-800/80 dark:bg-stone-950/85">
				<div className="flex h-14 items-center justify-between gap-3 px-4 md:px-6">
					<div className="flex min-w-0 items-center gap-2.5">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<Activity className="h-4 w-4 shrink-0 text-orange-500" />
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							订阅源信噪比体检
						</h2>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<div className="flex rounded-lg bg-stone-100 p-0.5 text-xs dark:bg-stone-900">
							{[7, 30, 90].map((d) => (
								<button
									key={d}
									type="button"
									onClick={() => onChangeDays(d)}
									className={`rounded-md px-2.5 py-1 font-medium transition ${
										days === d
											? "bg-white text-stone-900 shadow-2xs dark:bg-stone-800 dark:text-stone-100"
											: "text-stone-500 hover:text-stone-800 dark:text-stone-400 dark:hover:text-stone-200"
									}`}
								>
									{d}天
								</button>
							))}
						</div>
						<button
							type="button"
							onClick={onRefresh}
							disabled={isFetching}
							title="刷新体检数据"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin text-orange-500" : ""}`} />
						</button>
					</div>
				</div>
			</header>

			<div className="safe-bottom flex-1 overflow-y-auto px-4 py-5 md:px-6">
				<div className="mx-auto max-w-5xl space-y-5">
					{/* Top Summary Grid */}
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
						<div className="rounded-2xl border border-stone-200/80 bg-white p-4 dark:border-stone-800 dark:bg-stone-900/60">
							<div className="text-[11px] font-medium text-stone-500 dark:text-stone-400">订阅分层分布</div>
							<div className="mt-1.5 text-xl font-bold tabular-nums text-stone-900 dark:text-stone-100">
								{summary?.total_feeds ?? 0}
							</div>
							<div className="mt-1 text-[11px] text-stone-500 dark:text-stone-400">
								核心 {summary?.core_feeds ?? 0} · 普通 {summary?.normal_feeds ?? 0} · 仅精选{" "}
								{summary?.filter_feeds ?? 0}
							</div>
						</div>

						<div className="rounded-2xl border border-amber-200/80 bg-amber-50/50 p-4 dark:border-amber-500/25 dark:bg-amber-950/20">
							<div className="text-[11px] font-medium text-amber-800 dark:text-amber-300">建议降噪（转仅精选）</div>
							<div className="mt-1.5 text-xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
								{summary?.suggest_filter_count ?? 0}
							</div>
							<div className="mt-1 text-[11px] text-amber-800/75 dark:text-amber-300/75">
								高产低分或低打开率源
							</div>
						</div>

						<div className="rounded-2xl border border-red-200/80 bg-red-50/50 p-4 dark:border-red-500/25 dark:bg-red-950/20">
							<div className="text-[11px] font-medium text-red-700 dark:text-red-300">建议清理 / 异常源</div>
							<div className="mt-1.5 text-xl font-bold tabular-nums text-red-600 dark:text-red-400">
								{summary?.suggest_unsubscribe_count ?? 0}
							</div>
							<div className="mt-1 text-[11px] text-red-700/75 dark:text-red-300/75">
								长期报错或高噪声零互动
							</div>
						</div>

						<div className="rounded-2xl border border-stone-200/80 bg-white p-4 dark:border-stone-800 dark:bg-stone-900/60">
							<div className="text-[11px] font-medium text-stone-500 dark:text-stone-400">近 {days} 天正负反馈</div>
							<div className="mt-1.5 flex items-center gap-3 text-lg font-bold tabular-nums">
								<span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
									<Star className="h-4 w-4 fill-current" />
									{summary?.starred_recent ?? 0}
								</span>
								<span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
									<ThumbsDown className="h-4 w-4" />
									{summary?.disliked_recent ?? 0}
								</span>
							</div>
							<div className="mt-1 text-[11px] text-stone-500 dark:text-stone-400">
								可用于 AI 进化个人兴趣画像
							</div>
						</div>
					</div>

					{/* Personal Taste Evolution Banner */}
					<div className="rounded-2xl border border-orange-200/80 bg-gradient-to-r from-orange-50/80 to-amber-50/60 p-4 dark:border-orange-500/25 dark:from-orange-950/25 dark:to-amber-950/15">
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="min-w-0">
								<div className="flex items-center gap-1.5 text-xs font-bold text-orange-800 dark:text-orange-300">
									<Sparkles className="h-4 w-4" />
									<span>个人品味进化 · AI 兴趣画像闭环</span>
								</div>
								<p className="mt-1 text-xs leading-relaxed text-orange-900/75 dark:text-orange-200/75">
									汇总你近期的 ⭐ 星标、高分精读与 👎 不感兴趣反馈，由 AI 提炼你的「关注主题」与「屏蔽偏好」并驱动未来文章评分。
								</p>
							</div>
							<div className="flex shrink-0 items-center gap-2">
								<button
									type="button"
									onClick={onOpenSettings}
									className="flex h-8 items-center rounded-lg border border-orange-300/80 bg-white px-3 text-xs font-medium text-orange-800 transition hover:bg-orange-50 dark:border-orange-500/30 dark:bg-stone-900 dark:text-orange-200"
								>
									手动编辑画像与规则
								</button>
								<button
									type="button"
									onClick={handleEvolveProfile}
									disabled={evolving}
									className="flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 disabled:opacity-50"
								>
									{evolving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
									<span>AI 一键提炼画像</span>
								</button>
							</div>
						</div>

						{suggestion && (
							<div className="mt-4 space-y-3 rounded-xl border border-orange-200/90 bg-white/90 p-3.5 text-xs dark:border-orange-500/30 dark:bg-stone-900/90">
								<div className="flex items-center justify-between gap-2">
									<span className="font-semibold text-stone-900 dark:text-stone-100">
										AI 画像建议（基于 {suggestion.positive_count} 条正向 + {suggestion.negative_count} 条负向反馈）
									</span>
									<button
										type="button"
										onClick={() => setSuggestion(null)}
										className="text-stone-400 hover:text-stone-700 dark:hover:text-stone-200"
									>
										忽略
									</button>
								</div>
								<p className="leading-relaxed text-stone-600 dark:text-stone-300">{suggestion.reasoning}</p>
								<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
									<div className="rounded-lg bg-emerald-50/70 p-2.5 dark:bg-emerald-950/30">
										<div className="font-semibold text-emerald-800 dark:text-emerald-300">建议关注主题</div>
										<p className="mt-1 leading-relaxed text-stone-700 dark:text-stone-200">
											{suggestion.suggested_interest_topics || "（无变更）"}
										</p>
									</div>
									<div className="rounded-lg bg-rose-50/70 p-2.5 dark:bg-rose-950/30">
										<div className="font-semibold text-rose-800 dark:text-rose-300">建议屏蔽偏好</div>
										<p className="mt-1 leading-relaxed text-stone-700 dark:text-stone-200">
											{suggestion.suggested_avoid_topics || "（无变更）"}
										</p>
									</div>
								</div>
								<div className="flex justify-end">
									<button
										type="button"
										onClick={handleAdoptSuggestion}
										disabled={adopting}
										className="flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
									>
										{adopting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
										<span>采纳并保存画像</span>
									</button>
								</div>
							</div>
						)}
					</div>

					{/* Filter & Sort Controls */}
					<div className="flex flex-wrap items-center justify-between gap-2.5">
						<div className="flex flex-wrap items-center gap-1.5">
							{(
								[
									["all", "全部源"],
									["actionable", "建议降噪 / 清理"],
									["healthy", "表现良好"],
									["errors", "抓取报错"],
								] as Array<[FilterTab, string]>
							).map(([key, label]) => (
								<button
									key={key}
									type="button"
									onClick={() => setTab(key)}
									className={`h-8 rounded-lg px-3 text-xs font-medium transition ${
										tab === key
											? "bg-stone-900 text-white dark:bg-orange-500"
											: "bg-white text-stone-600 ring-1 ring-stone-200/80 hover:bg-stone-100 dark:bg-stone-900 dark:text-stone-300 dark:ring-stone-800 dark:hover:bg-stone-800"
									}`}
								>
									{label}
								</button>
							))}
						</div>

						<select
							value={sortKey}
							onChange={(e) => setSortKey(e.target.value as SortKey)}
							className="h-8 rounded-lg border border-stone-200/90 bg-white px-2.5 text-xs text-stone-700 outline-none dark:border-stone-800 dark:bg-stone-900 dark:text-stone-200"
						>
							<option value="priority">按诊断优先级排序</option>
							<option value="volume">按发文量从多到少</option>
							<option value="open_rate">按打开率从低到高</option>
							<option value="avg_score">按平均 AI 评分从高到低</option>
						</select>
					</div>

					{/* Feeds Health List */}
					{isLoading ? (
						<div className="space-y-2.5">
							{Array.from({ length: 5 }).map((_, i) => (
								<div
									key={i}
									className="h-24 animate-pulse rounded-2xl border border-stone-200/70 bg-white dark:border-stone-800 dark:bg-stone-900/50"
								/>
							))}
						</div>
					) : filteredFeeds.length === 0 ? (
						<div className="rounded-2xl border border-dashed border-stone-300/90 bg-white/70 p-10 text-center text-xs text-stone-500 dark:border-stone-800 dark:bg-stone-900/40 dark:text-stone-400">
							当前筛选条件下没有订阅源
						</div>
					) : (
						<div className="space-y-2.5">
							{filteredFeeds.map((feed) => {
								const busy = busyFeedId === feed.feed_id;
								const badgeClass =
									feed.recommendation === "suggest_unsubscribe"
										? "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300"
										: feed.recommendation === "suggest_filter"
											? "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300"
											: feed.recommendation === "quiet"
												? "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400"
												: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300";

								const badgeText =
									feed.recommendation === "suggest_unsubscribe"
										? "建议清理"
										: feed.recommendation === "suggest_filter"
											? "建议转仅精选"
											: feed.recommendation === "quiet"
												? "近期安静"
												: `健康 · ${feed.signal_score}分`;

								return (
									<div
										key={feed.feed_id}
										className="rounded-2xl border border-stone-200/80 bg-white p-4 transition hover:border-stone-300 dark:border-stone-800 dark:bg-stone-900/60 dark:hover:border-stone-700"
									>
										<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-2">
													<button
														type="button"
														onClick={() => onOpenFeed(feed.feed_id, feed.title)}
														className={`truncate text-left text-sm font-bold text-stone-900 hover:text-orange-600 dark:text-stone-100 dark:hover:text-orange-400 ${
															feed.is_paused ? "line-through opacity-60" : ""
														}`}
													>
														{feed.title}
													</button>
													{feed.folder_name && (
														<span className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-500 dark:bg-stone-800 dark:text-stone-400">
															{feed.folder_name}
														</span>
													)}
													<span className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${badgeClass}`}>
														{badgeText}
													</span>
													{feed.error_count > 0 && (
														<span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:bg-red-950/40 dark:text-red-300">
															<AlertTriangle className="h-3 w-3" />
															报错 {feed.error_count} 次
														</span>
													)}
												</div>

												<p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
													{feed.recommendation_reason}
												</p>

												<div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-stone-600 tabular-nums dark:text-stone-400">
													<span>
														发文 <strong className="text-stone-900 dark:text-stone-200">{feed.article_count}</strong>
													</span>
													<span>
														4★+ 占比{" "}
														<strong className="text-stone-900 dark:text-stone-200">
															{feed.high_score_rate !== null ? `${Math.round(feed.high_score_rate * 100)}%` : "—"}
														</strong>
													</span>
													<span>
														均分{" "}
														<strong className="text-stone-900 dark:text-stone-200">
															{feed.avg_score !== null ? `${feed.avg_score}★` : "—"}
														</strong>
													</span>
													<span>
														真实打开{" "}
														<strong className="text-stone-900 dark:text-stone-200">
															{feed.opened_count} ({Math.round(feed.open_rate * 100)}%)
														</strong>
													</span>
													{feed.starred_count > 0 && (
														<span className="text-amber-600 dark:text-amber-400">⭐ {feed.starred_count}</span>
													)}
													{feed.disliked_count > 0 && (
														<span className="text-rose-600 dark:text-rose-400">👎 {feed.disliked_count}</span>
													)}
													{feed.muted_count > 0 && (
														<span className="text-stone-400">规则拦截 {feed.muted_count}</span>
													)}
												</div>
											</div>

											{/* Quick Actions */}
											<div className="flex shrink-0 flex-wrap items-center gap-1.5">
												<div className="flex rounded-lg bg-stone-100 p-0.5 text-[11px] dark:bg-stone-800">
													{TIER_OPTIONS.map((opt) => {
														const active = feed.tier === opt.value;
														return (
															<button
																key={opt.value}
																type="button"
																disabled={busy}
																onClick={() => handleChangeTier(feed, opt.value)}
																className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
																	active
																		? opt.value === "core"
																			? "bg-orange-500 text-white shadow-2xs"
																			: opt.value === "filter"
																				? "bg-amber-600 text-white shadow-2xs"
																				: "bg-white text-stone-900 shadow-2xs dark:bg-stone-700 dark:text-stone-100"
																		: "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
																}`}
															>
																{opt.value === "core" && <Flame className="h-3 w-3" />}
																{opt.value === "filter" && <Filter className="h-3 w-3" />}
																<span>{opt.label}</span>
															</button>
														);
													})}
												</div>

												<button
													type="button"
													disabled={busy}
													onClick={() => handleTogglePause(feed)}
													title={feed.is_paused ? "恢复定时抓取" : "暂停定时抓取"}
													className="flex h-7 w-7 items-center justify-center rounded-lg border border-stone-200/80 text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 dark:border-stone-700 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
												>
													{feed.is_paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
												</button>
												<button
													type="button"
													disabled={busy}
													onClick={() => handleDeleteFeed(feed)}
													title="取消订阅"
													className="flex h-7 w-7 items-center justify-center rounded-lg border border-stone-200/80 text-stone-400 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:border-stone-700 dark:hover:border-red-900 dark:hover:bg-red-950/40 dark:hover:text-red-400"
												>
													<Trash2 className="h-3.5 w-3.5" />
												</button>
											</div>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>
			</div>
		</main>
	);
}
