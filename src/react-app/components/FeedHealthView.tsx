import {
	Activity,
	AlertTriangle,
	BarChart3,
	Check,
	CheckCircle2,
	ChevronDown,
	Filter,
	Flame,
	Layers,
	Loader2,
	Menu,
	Pause,
	Play,
	RefreshCw,
	Rss,
	Sparkles,
	Star,
	ThumbsDown,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FeedHealthItem, FeedHealthResponse, FeedTier, ProfileEvolutionSuggestion } from "../../shared/types";
import { api } from "../lib/api";
import { ConfirmDialog, SegmentedControl } from "./ui";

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
type SortKey = "priority" | "volume" | "open_rate" | "avg_score" | "duplicate_rate";
type DaysOption = "7" | "30" | "90";
type ScoreDistWindow = "7d" | "30d";

const SCORE_DIST_WINDOW_OPTIONS: ReadonlyArray<{ value: ScoreDistWindow; label: string }> = [
	{ value: "7d", label: "近 7 天" },
	{ value: "30d", label: "近 30 天" },
];

const SCORE_BUCKET_META: ReadonlyArray<{
	score: 5 | 4 | 3 | 2 | 1;
	label: string;
	badgeClass: string;
	barClass: string;
}> = [
	{
		score: 5,
		label: "5★ 必读",
		badgeClass: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
		barClass: "bg-gradient-to-r from-amber-400 to-yellow-500",
	},
	{
		score: 4,
		label: "4★ 推荐",
		badgeClass: "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300",
		barClass: "bg-orange-500 dark:bg-orange-400",
	},
	{
		score: 3,
		label: "3★ 常规",
		badgeClass: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
		barClass: "bg-stone-400 dark:bg-stone-500",
	},
	{
		score: 2,
		label: "2★ 较弱",
		badgeClass: "bg-slate-100 text-slate-500 dark:bg-slate-800/80 dark:text-slate-400",
		barClass: "bg-slate-300 dark:bg-slate-600",
	},
	{
		score: 1,
		label: "1★ 略过",
		badgeClass: "bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300",
		barClass: "bg-rose-300/90 dark:bg-rose-500/50",
	},
];

const TIER_OPTIONS: Array<{ value: FeedTier; label: string }> = [
	{ value: "core", label: "核心" },
	{ value: "normal", label: "普通" },
	{ value: "filter", label: "仅精选" },
];

const DAYS_OPTIONS: Array<{ value: DaysOption; label: string }> = [
	{ value: "7", label: "7天" },
	{ value: "30", label: "30天" },
	{ value: "90", label: "90天" },
];

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
	{ value: "priority", label: "诊断优先" },
	{ value: "volume", label: "发文量" },
	{ value: "open_rate", label: "打开率" },
	{ value: "avg_score", label: "AI 均分" },
	{ value: "duplicate_rate", label: "重复率" },
];

function clampPercent(ratio: number): number {
	if (!Number.isFinite(ratio)) return 0;
	return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

function getRatioTone(ratio: number | null, highThreshold: number, midThreshold: number, invert = false) {
	if (ratio === null) {
		return {
			barClass: "bg-stone-300 dark:bg-stone-700",
			textClass: "text-stone-400 dark:text-stone-500",
		};
	}
	if (invert) {
		if (ratio >= highThreshold) {
			return {
				barClass: "bg-rose-500 dark:bg-rose-400",
				textClass: "text-rose-700 dark:text-rose-300",
			};
		}
		if (ratio >= midThreshold) {
			return {
				barClass: "bg-amber-500 dark:bg-amber-400",
				textClass: "text-amber-700 dark:text-amber-300",
			};
		}
		return {
			barClass: "bg-stone-400 dark:bg-stone-500",
			textClass: "text-stone-600 dark:text-stone-400",
		};
	}
	if (ratio >= highThreshold) {
		return {
			barClass: "bg-emerald-500 dark:bg-emerald-400",
			textClass: "text-emerald-700 dark:text-emerald-300",
		};
	}
	if (ratio >= midThreshold) {
		return {
			barClass: "bg-amber-500 dark:bg-amber-400",
			textClass: "text-amber-700 dark:text-amber-300",
		};
	}
	return {
		barClass: "bg-stone-400 dark:bg-stone-500",
		textClass: "text-stone-600 dark:text-stone-400",
	};
}

function FeedFavicon({ iconUrl, title, paused }: { iconUrl: string | null; title: string; paused: boolean }) {
	const [broken, setBroken] = useState(false);

	useEffect(() => {
		setBroken(false);
	}, [iconUrl]);

	const initial = title.trim().charAt(0).toUpperCase();

	return (
		<div
			className={`flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-stone-200/80 bg-stone-50 dark:border-stone-800 dark:bg-stone-800/70 ${
				paused ? "opacity-55 grayscale" : ""
			}`}
		>
			{iconUrl && !broken ? (
				<img
					src={iconUrl}
					alt=""
					loading="lazy"
					decoding="async"
					referrerPolicy="no-referrer"
					onError={() => setBroken(true)}
					className="h-5 w-5 rounded-xs object-contain"
				/>
			) : initial ? (
				<span className="text-xs font-bold text-stone-600 dark:text-stone-300">{initial}</span>
			) : (
				<Rss className="h-4 w-4 text-stone-400 dark:text-stone-500" />
			)}
		</div>
	);
}

function MetricProgressBar({
	label,
	ratio,
	detailText,
	highThreshold,
	midThreshold,
	invert = false,
}: {
	label: string;
	ratio: number | null;
	detailText?: string;
	highThreshold: number;
	midThreshold: number;
	invert?: boolean;
}) {
	const pct = ratio === null ? 0 : clampPercent(ratio);
	const tone = getRatioTone(ratio, highThreshold, midThreshold, invert);

	return (
		<div className="min-w-[140px] flex-1 rounded-xl border border-stone-200/60 bg-stone-50/70 px-2.5 py-2 dark:border-stone-800/70 dark:bg-stone-950/40">
			<div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
				<span className="text-stone-500 dark:text-stone-400">{label}</span>
				<span className={`font-semibold ${tone.textClass}`}>
					{ratio === null ? "—" : `${pct}%`}
					{detailText ? (
						<span className="ml-1 font-normal text-stone-400 dark:text-stone-500">{detailText}</span>
					) : null}
				</span>
			</div>
			<div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-stone-200/80 dark:bg-stone-800">
				<div
					className={`h-full rounded-full transition-[width] duration-300 ${tone.barClass}`}
					style={{ width: ratio === null ? "0%" : `${Math.max(pct, pct > 0 ? 4 : 0)}%` }}
				/>
			</div>
		</div>
	);
}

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
	const [distWindow, setDistWindow] = useState<ScoreDistWindow>("7d");
	const [busyFeedId, setBusyFeedId] = useState<string | null>(null);
	const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});
	const [pendingDeleteFeed, setPendingDeleteFeed] = useState<FeedHealthItem | null>(null);
	const [deletingFeed, setDeletingFeed] = useState(false);
	const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
	const [batchBusy, setBatchBusy] = useState(false);
	const [evolving, setEvolving] = useState(false);
	const [suggestion, setSuggestion] = useState<ProfileEvolutionSuggestion | null>(null);
	const [draftDismissed, setDraftDismissed] = useState(false);
	const [adopting, setAdopting] = useState(false);

	const activeSuggestion = suggestion ?? (!draftDismissed ? (report?.profile_draft ?? null) : null);
	const isAutoDraft = !suggestion && Boolean(!draftDismissed && report?.profile_draft);

	const feeds = report?.feeds ?? [];

	const tabCounts = useMemo(() => {
		let actionable = 0;
		let healthy = 0;
		let errors = 0;
		for (const item of feeds) {
			if (item.recommendation === "suggest_filter" || item.recommendation === "suggest_unsubscribe") {
				actionable++;
			}
			if (item.recommendation === "healthy") {
				healthy++;
			}
			if (item.error_count > 0 || Boolean(item.last_error)) {
				errors++;
			}
		}
		return {
			all: feeds.length,
			actionable,
			healthy,
			errors,
		};
	}, [feeds]);

	const suggestFilterCandidates = useMemo(
		() => feeds.filter((item) => item.recommendation === "suggest_filter" && item.tier !== "filter"),
		[feeds],
	);

	const filteredFeeds = useMemo(() => {
		const matched = feeds.filter((item) => {
			if (tab === "actionable") {
				return item.recommendation === "suggest_filter" || item.recommendation === "suggest_unsubscribe";
			}
			if (tab === "healthy") {
				return item.recommendation === "healthy";
			}
			if (tab === "errors") {
				return item.error_count > 0 || Boolean(item.last_error);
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
		} else if (sortKey === "duplicate_rate") {
			sorted.sort((a, b) => {
				const rateA = a.duplicate_rate ?? (a.article_count > 0 ? (a.duplicate_count ?? 0) / a.article_count : 0);
				const rateB = b.duplicate_rate ?? (b.article_count > 0 ? (b.duplicate_count ?? 0) / b.article_count : 0);
				return rateB - rateA || (b.duplicate_count ?? 0) - (a.duplicate_count ?? 0);
			});
		}
		return sorted;
	}, [feeds, tab, sortKey]);

	const toggleErrorPanel = (feedId: string) => {
		setExpandedErrors((prev) => ({ ...prev, [feedId]: !prev[feedId] }));
	};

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

	const handleConfirmDeleteFeed = async () => {
		if (!pendingDeleteFeed) return;
		const target = pendingDeleteFeed;
		setDeletingFeed(true);
		setBusyFeedId(target.feed_id);
		try {
			await api.deleteFeed(target.feed_id);
			onNotify(`已取消订阅「${target.title}」`);
			setPendingDeleteFeed(null);
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "取消订阅失败", "error");
		} finally {
			setDeletingFeed(false);
			setBusyFeedId(null);
		}
	};

	const handleConfirmBatchFilter = async () => {
		if (suggestFilterCandidates.length === 0) {
			setBatchConfirmOpen(false);
			return;
		}
		setBatchBusy(true);
		try {
			const results = await Promise.allSettled(
				suggestFilterCandidates.map((feed) => api.updateFeed(feed.feed_id, { tier: "filter" })),
			);
			const succeeded = results.filter((r) => r.status === "fulfilled").length;
			const failed = results.length - succeeded;
			if (failed === 0) {
				onNotify(`已将 ${succeeded} 个建议降噪源批量转为「仅精选」`);
			} else if (succeeded > 0) {
				onNotify(`已将 ${succeeded} 个源转为「仅精选」，${failed} 个操作失败`, "error");
			} else {
				onNotify("批量转为仅精选失败，请稍后重试", "error");
			}
			setBatchConfirmOpen(false);
			if (succeeded > 0) {
				onFeedMutated();
			}
		} finally {
			setBatchBusy(false);
		}
	};

	const handleEvolveProfile = async () => {
		setEvolving(true);
		try {
			const { suggestion: next } = await api.evolveProfile();
			setSuggestion(next);
			setDraftDismissed(false);
			onNotify("已生成兴趣画像优化建议，请预览确认");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "提炼兴趣画像失败", "error");
		} finally {
			setEvolving(false);
		}
	};

	const handleDismissSuggestion = async () => {
		if (suggestion) {
			setSuggestion(null);
			return;
		}
		if (report?.profile_draft) {
			setDraftDismissed(true);
			try {
				await api.dismissProfileDraft();
				onFeedMutated();
			} catch (err) {
				onNotify(err instanceof Error ? err.message : "忽略建议失败", "error");
			}
		}
	};

	const handleAdoptSuggestion = async () => {
		if (!activeSuggestion) return;
		setAdopting(true);
		try {
			await api.updateSettings({
				interest_topics: activeSuggestion.suggested_interest_topics,
				avoid_topics: activeSuggestion.suggested_avoid_topics,
			});
			setSuggestion(null);
			setDraftDismissed(true);
			onNotify("已采纳新的个人兴趣画像，将用于后续 AI 打分");
			onFeedMutated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "保存兴趣画像失败", "error");
		} finally {
			setAdopting(false);
		}
	};

	const summary = report?.summary;
	const showKpiSkeleton = isLoading && !report;
	const daysValue: DaysOption = days === 7 ? "7" : days === 90 ? "90" : "30";

	const batchPreviewNames = suggestFilterCandidates
		.slice(0, 4)
		.map((f) => `「${f.title}」`)
		.join("、");
	const batchDescription =
		suggestFilterCandidates.length > 4
			? `即将把 ${batchPreviewNames} 等共 ${suggestFilterCandidates.length} 个高产低分或低打开率订阅源切换为「仅精选」分层，减少信息流噪声。`
			: `即将把 ${batchPreviewNames}（共 ${suggestFilterCandidates.length} 个订阅源）切换为「仅精选」分层，减少信息流噪声。`;

	return (
		<main className="flex min-w-0 flex-1 flex-col bg-stone-50/70 dark:bg-stone-950">
			{/* Header Bar (56px datum, unified frosted glass) */}
			<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/85 backdrop-blur-md dark:border-stone-800/80 dark:bg-stone-950/85">
				<div className="flex h-14 items-center justify-between gap-3 px-4 md:px-6">
					<div className="flex min-w-0 items-center gap-2.5">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<Activity className="h-4 w-4 shrink-0 text-orange-500" />
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							订阅源信噪比体检
						</h2>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<SegmentedControl<DaysOption>
							options={DAYS_OPTIONS}
							value={daysValue}
							onChange={(val) => onChangeDays(Number(val))}
							size="sm"
							ariaLabel="统计时间范围"
						/>
						<button
							type="button"
							onClick={onRefresh}
							disabled={isFetching}
							title="刷新体检数据"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-900 active:scale-[0.97] disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin text-orange-500" : ""}`} />
						</button>
					</div>
				</div>
			</header>

			<div className="safe-bottom flex-1 overflow-y-auto px-4 py-5 md:px-6">
				<div className="mx-auto max-w-5xl space-y-5">
					{/* Top Summary KPI Grid (Skeleton while loading; interactive filter switchers once loaded) */}
					{showKpiSkeleton ? (
						<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
							{Array.from({ length: 4 }).map((_, i) => (
								<div
									key={i}
									className="animate-pulse rounded-2xl border border-stone-200/80 bg-white p-4 dark:border-stone-800 dark:bg-stone-900/60"
								>
									<div className="h-3 w-20 rounded bg-stone-200/80 dark:bg-stone-800" />
									<div className="mt-2.5 h-6 w-12 rounded bg-stone-200/90 dark:bg-stone-800" />
									<div className="mt-2.5 h-3 w-28 rounded bg-stone-100 dark:bg-stone-800/60" />
								</div>
							))}
						</div>
					) : (
						<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
							{/* KPI 1 -> all */}
							<button
								type="button"
								onClick={() => setTab("all")}
								aria-pressed={tab === "all"}
								className={`group rounded-2xl border p-4 text-left transition active:scale-[0.985] ${
									tab === "all"
										? "border-stone-400 bg-white shadow-xs ring-2 ring-stone-900/10 dark:border-stone-500 dark:bg-stone-900/90 dark:ring-stone-100/10"
										: "border-stone-200/80 bg-white hover:border-stone-300 hover:shadow-2xs dark:border-stone-800 dark:bg-stone-900/60 dark:hover:border-stone-700"
								}`}
							>
								<div className="flex items-center justify-between gap-2 text-[11px] font-medium text-stone-500 dark:text-stone-400">
									<span>订阅分层分布</span>
									{tab === "all" && (
										<span className="h-1.5 w-1.5 rounded-full bg-stone-900 dark:bg-orange-400" />
									)}
								</div>
								<div className="mt-1.5 text-xl font-bold tabular-nums text-stone-900 dark:text-stone-100">
									{summary?.total_feeds ?? 0}
								</div>
								<div className="mt-1 text-[11px] text-stone-500 tabular-nums dark:text-stone-400">
									核心 {summary?.core_feeds ?? 0} · 普通 {summary?.normal_feeds ?? 0} · 仅精选{" "}
									{summary?.filter_feeds ?? 0}
								</div>
							</button>

							{/* KPI 2 -> actionable */}
							<button
								type="button"
								onClick={() => setTab("actionable")}
								aria-pressed={tab === "actionable"}
								className={`group rounded-2xl border p-4 text-left transition active:scale-[0.985] ${
									tab === "actionable"
										? "border-amber-400 bg-amber-50/80 shadow-xs ring-2 ring-amber-500/20 dark:border-amber-400/70 dark:bg-amber-950/35 dark:ring-amber-400/20"
										: "border-amber-200/80 bg-amber-50/50 hover:border-amber-300 hover:bg-amber-50/75 dark:border-amber-500/25 dark:bg-amber-950/20 dark:hover:border-amber-500/45"
								}`}
							>
								<div className="flex items-center justify-between gap-2 text-[11px] font-medium text-amber-800 dark:text-amber-300">
									<span>建议降噪（转仅精选）</span>
									{tab === "actionable" && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />}
								</div>
								<div className="mt-1.5 text-xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
									{summary?.suggest_filter_count ?? 0}
								</div>
								<div className="mt-1 text-[11px] text-amber-800/75 dark:text-amber-300/75">
									高产低分或低打开率源 · 点击筛选
								</div>
							</button>

							{/* KPI 3 -> errors */}
							<button
								type="button"
								onClick={() => setTab("errors")}
								aria-pressed={tab === "errors"}
								className={`group rounded-2xl border p-4 text-left transition active:scale-[0.985] ${
									tab === "errors"
										? "border-red-400 bg-red-50/85 shadow-xs ring-2 ring-red-500/20 dark:border-red-400/70 dark:bg-red-950/35 dark:ring-red-400/20"
										: "border-red-200/80 bg-red-50/50 hover:border-red-300 hover:bg-red-50/75 dark:border-red-500/25 dark:bg-red-950/20 dark:hover:border-red-500/45"
								}`}
							>
								<div className="flex items-center justify-between gap-2 text-[11px] font-medium text-red-700 dark:text-red-300">
									<span>抓取异常 / 待清理</span>
									{tab === "errors" && <span className="h-1.5 w-1.5 rounded-full bg-red-500" />}
								</div>
								<div className="mt-1.5 text-xl font-bold tabular-nums text-red-600 dark:text-red-400">
									{tabCounts.errors}
								</div>
								<div className="mt-1 text-[11px] text-red-700/75 tabular-nums dark:text-red-300/75">
									建议清理 {summary?.suggest_unsubscribe_count ?? 0} 个 · 点击排查
								</div>
							</button>

							{/* KPI 4 -> healthy */}
							<button
								type="button"
								onClick={() => setTab("healthy")}
								aria-pressed={tab === "healthy"}
								className={`group rounded-2xl border p-4 text-left transition active:scale-[0.985] ${
									tab === "healthy"
										? "border-emerald-400 bg-emerald-50/60 shadow-xs ring-2 ring-emerald-500/20 dark:border-emerald-400/70 dark:bg-emerald-950/30 dark:ring-emerald-400/20"
										: "border-stone-200/80 bg-white hover:border-emerald-300/80 hover:shadow-2xs dark:border-stone-800 dark:bg-stone-900/60 dark:hover:border-emerald-500/40"
								}`}
							>
								<div className="flex items-center justify-between gap-2 text-[11px] font-medium text-stone-500 dark:text-stone-400">
									<span>近 {days} 天正负反馈</span>
									{tab === "healthy" && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
								</div>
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
								<div className="mt-1 text-[11px] text-stone-500 tabular-nums dark:text-stone-400">
									健康源 {tabCounts.healthy} 个 · 点击查看
								</div>
							</button>
						</div>
					)}

					{/* AI Score Distribution Calibration Panel */}
					{report?.score_distribution && (() => {
						const dist = report.score_distribution;
						const activeBuckets = distWindow === "7d" ? dist.days7 : dist.days30;
						const activeTotal = distWindow === "7d" ? dist.total7 : dist.total30;
						const countByScore = new Map<number, number>();
						for (const item of activeBuckets) {
							countByScore.set(item.score, item.count);
						}
						const showCalibrationWarning =
							dist.total7 >= 10 && dist.dominantShare7 > 0.55 && dist.dominantBucket7 !== null;

						return (
							<section className="rounded-2xl border border-stone-200/80 bg-white p-4 dark:border-stone-800 dark:bg-stone-900/60">
								<div className="flex flex-wrap items-center justify-between gap-2.5">
									<div className="flex flex-wrap items-center gap-2">
										<div className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
											<BarChart3 className="h-4 w-4 text-orange-500" />
											<span>AI 评分分布校准</span>
										</div>
										<span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium tabular-nums text-stone-500 dark:bg-stone-800 dark:text-stone-400">
											共 {activeTotal} 篇已评分
										</span>
									</div>
									<SegmentedControl<ScoreDistWindow>
										options={SCORE_DIST_WINDOW_OPTIONS}
										value={distWindow}
										onChange={setDistWindow}
										size="xs"
										ariaLabel="评分分布统计窗口"
									/>
								</div>

								{showCalibrationWarning && (
									<div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/35 dark:text-amber-200">
										<span className="inline-flex items-center gap-1.5 font-medium">
											<AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
											<span>
												近 7 天评分集中在 {dist.dominantBucket7}★ ({Math.round(dist.dominantShare7 * 100)}
												%)，可检查评分偏好或刷新文章评分
											</span>
										</span>
										<button
											type="button"
											onClick={onOpenSettings}
											className="shrink-0 rounded-md border border-amber-300/90 bg-white/90 px-2 py-0.5 text-[11px] font-semibold text-amber-800 transition hover:bg-amber-100 active:scale-[0.97] dark:border-amber-500/40 dark:bg-stone-900 dark:text-amber-200"
										>
											调整偏好
										</button>
									</div>
								)}

								{activeTotal === 0 ? (
									<p className="mt-3 text-xs text-stone-400 dark:text-stone-500">
										{distWindow === "7d" ? "近 7 天暂无已评分文章" : "近 30 天暂无已评分文章"}
									</p>
								) : (
									<div className="mt-3.5 space-y-2">
										{SCORE_BUCKET_META.map((bucket) => {
											const count = countByScore.get(bucket.score) ?? 0;
											const pct = activeTotal > 0 ? Math.round((count / activeTotal) * 100) : 0;
											return (
												<div key={bucket.score} className="flex items-center gap-3 text-xs">
													<span
														className={`w-16 shrink-0 rounded-md px-1.5 py-0.5 text-center text-[11px] font-semibold tabular-nums ${bucket.badgeClass}`}
													>
														{bucket.label}
													</span>
													<div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-stone-100 dark:bg-stone-800">
														<div
															className={`h-full rounded-full transition-[width] duration-300 ${bucket.barClass}`}
															style={{ width: count > 0 ? `${Math.max(pct, 2)}%` : "0%" }}
														/>
													</div>
													<span className="w-20 shrink-0 text-right text-[11px] font-medium tabular-nums text-stone-600 dark:text-stone-300">
														{count} 篇 · {pct}%
													</span>
												</div>
											);
										})}
									</div>
								)}
							</section>
						);
					})()}

					{/* Personal Taste Evolution Banner */}
					<div className="rounded-2xl border border-orange-200/80 bg-gradient-to-r from-orange-50/80 to-amber-50/60 p-4 dark:border-orange-500/25 dark:from-orange-950/25 dark:to-amber-950/15">
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="min-w-0">
								<div className="flex items-center gap-1.5 text-xs font-bold text-orange-800 dark:text-orange-300">
									<Sparkles className="h-4 w-4" />
									<span>个人品味进化 · AI 兴趣画像闭环</span>
								</div>
								<p className="mt-1 text-xs leading-relaxed text-orange-900/75 dark:text-orange-200/75">
									汇总你近期的{" "}
									<span className="inline-flex items-center gap-0.5 font-medium text-amber-700 dark:text-amber-300">
										<Star className="h-3 w-3 fill-current" />
										星标
									</span>
									、高分精读与{" "}
									<span className="inline-flex items-center gap-0.5 font-medium text-rose-700 dark:text-rose-300">
										<ThumbsDown className="h-3 w-3" />
										不感兴趣
									</span>{" "}
									反馈，由 AI 提炼你的「关注主题」与「屏蔽偏好」并驱动未来文章评分。
								</p>
							</div>
							<div className="flex shrink-0 items-center gap-2">
								<button
									type="button"
									onClick={onOpenSettings}
									className="flex h-8 items-center rounded-lg border border-orange-300/80 bg-white px-3 text-xs font-medium text-orange-800 transition hover:bg-orange-50 active:scale-[0.97] dark:border-orange-500/30 dark:bg-stone-900 dark:text-orange-200"
								>
									手动编辑画像与规则
								</button>
								<button
									type="button"
									onClick={handleEvolveProfile}
									disabled={evolving}
									className="flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97] disabled:opacity-50"
								>
									{evolving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
									<span>AI 一键提炼画像</span>
								</button>
							</div>
						</div>

						{activeSuggestion && (
							<div className="mt-4 space-y-3 rounded-xl border border-orange-200/90 bg-white/90 p-3.5 text-xs dark:border-orange-500/30 dark:bg-stone-900/90">
								<div className="flex items-center justify-between gap-2">
									<span className="font-semibold text-stone-900 dark:text-stone-100">
										{isAutoDraft ? "本周 AI 自动提炼建议" : "AI 画像建议"}
										（基于 {activeSuggestion.positive_count} 条正向 + {activeSuggestion.negative_count} 条负向反馈）
									</span>
									<button
										type="button"
										onClick={handleDismissSuggestion}
										className="text-stone-400 transition hover:text-stone-700 dark:hover:text-stone-200"
									>
										忽略
									</button>
								</div>
								<p className="leading-relaxed text-stone-600 dark:text-stone-300">{activeSuggestion.reasoning}</p>
								<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
									<div className="rounded-lg bg-emerald-50/70 p-2.5 dark:bg-emerald-950/30">
										<div className="font-semibold text-emerald-800 dark:text-emerald-300">建议关注主题</div>
										<p className="mt-1 leading-relaxed text-stone-700 dark:text-stone-200">
											{activeSuggestion.suggested_interest_topics || "（无变更）"}
										</p>
									</div>
									<div className="rounded-lg bg-rose-50/70 p-2.5 dark:bg-rose-950/30">
										<div className="font-semibold text-rose-800 dark:text-rose-300">建议屏蔽偏好</div>
										<p className="mt-1 leading-relaxed text-stone-700 dark:text-stone-200">
											{activeSuggestion.suggested_avoid_topics || "（无变更）"}
										</p>
									</div>
								</div>
								<div className="flex justify-end">
									<button
										type="button"
										onClick={handleAdoptSuggestion}
										disabled={adopting}
										className="flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition hover:bg-emerald-700 active:scale-[0.97] disabled:opacity-50"
									>
										{adopting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
										<span>采纳并保存画像</span>
									</button>
								</div>
							</div>
						)}
					</div>

					{/* Filter Tabs (with real-time count capsules), Batch Action & Segmented Sort */}
					<div className="flex flex-wrap items-center justify-between gap-2.5">
						<div className="flex flex-wrap items-center gap-1.5">
							{(
								[
									["all", "全部源"],
									["actionable", "建议降噪 / 清理"],
									["healthy", "表现良好"],
									["errors", "抓取报错"],
								] as Array<[FilterTab, string]>
							).map(([key, label]) => {
								const active = tab === key;
								const count = tabCounts[key];
								return (
									<button
										key={key}
										type="button"
										onClick={() => setTab(key)}
										className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition active:scale-[0.97] ${
											active
												? "bg-stone-900 text-white dark:bg-orange-500"
												: "bg-white text-stone-600 ring-1 ring-stone-200/80 hover:bg-stone-100 dark:bg-stone-900 dark:text-stone-300 dark:ring-stone-800 dark:hover:bg-stone-800"
										}`}
									>
										<span>{label}</span>
										<span
											className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold tabular-nums ${
												active
													? "bg-white/20 text-white"
													: key === "errors" && count > 0
														? "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300"
														: key === "actionable" && count > 0
															? "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300"
															: "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400"
											}`}
										>
											{count}
										</span>
									</button>
								);
							})}

							{suggestFilterCandidates.length > 0 && (
								<button
									type="button"
									onClick={() => setBatchConfirmOpen(true)}
									disabled={batchBusy}
									className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-300/90 bg-amber-50 px-3 text-xs font-semibold text-amber-800 transition hover:bg-amber-100 active:scale-[0.97] disabled:opacity-50 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/65"
								>
									{batchBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Filter className="h-3.5 w-3.5" />}
									<span>按建议一键批量转为仅精选 ({suggestFilterCandidates.length})</span>
								</button>
							)}
						</div>

						<SegmentedControl<SortKey>
							options={SORT_OPTIONS}
							value={sortKey}
							onChange={setSortKey}
							size="sm"
							ariaLabel="订阅源排序方式"
							className="max-w-full overflow-x-auto"
						/>
					</div>

					{/* Feeds Health List */}
					{isLoading ? (
						<div className="space-y-2.5">
							{Array.from({ length: 5 }).map((_, i) => (
								<div
									key={i}
									className="animate-pulse rounded-2xl border border-stone-200/70 bg-white p-4 dark:border-stone-800 dark:bg-stone-900/50"
								>
									<div className="flex items-start gap-3">
										<div className="h-9 w-9 shrink-0 rounded-xl bg-stone-200/80 dark:bg-stone-800" />
										<div className="flex-1 space-y-2.5">
											<div className="h-4 w-48 rounded bg-stone-200/90 dark:bg-stone-800" />
											<div className="h-3 w-72 rounded bg-stone-100 dark:bg-stone-800/70" />
											<div className="flex gap-3 pt-1">
												<div className="h-9 w-40 rounded-xl bg-stone-100 dark:bg-stone-800/60" />
												<div className="h-9 w-40 rounded-xl bg-stone-100 dark:bg-stone-800/60" />
											</div>
										</div>
									</div>
								</div>
							))}
						</div>
					) : filteredFeeds.length === 0 ? (
						<div className="rounded-2xl border border-dashed border-stone-300/90 bg-white/70 p-10 text-center text-xs text-stone-500 dark:border-stone-800 dark:bg-stone-900/40 dark:text-stone-400">
							当前筛选条件下没有订阅源
						</div>
					) : (
						<div className="space-y-2.5">
							{filteredFeeds.map((feed) => {
								const busy = busyFeedId === feed.feed_id || batchBusy;
								const hasErrorDetail = Boolean(feed.last_error);
								const errorOpen = Boolean(expandedErrors[feed.feed_id]);
								const duplicateCount = feed.duplicate_count ?? 0;
								const duplicateRate =
									typeof feed.duplicate_rate === "number"
										? feed.duplicate_rate
										: feed.article_count > 0
											? duplicateCount / feed.article_count
											: 0;
								const isHighDuplicateFeed = feed.article_count > 0 && duplicateCount > 0 && duplicateRate >= 0.7;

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
										className="rounded-2xl border border-stone-200/80 bg-white p-4 transition-colors hover:border-stone-300 dark:border-stone-800 dark:bg-stone-900/60 dark:hover:border-stone-700"
									>
										<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
											<div className="flex min-w-0 flex-1 items-start gap-3">
												<FeedFavicon
													iconUrl={feed.icon_url}
													title={feed.title}
													paused={feed.is_paused === 1}
												/>

												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-2">
														<button
															type="button"
															onClick={() => onOpenFeed(feed.feed_id, feed.title)}
															className={`truncate text-left text-sm font-bold text-stone-900 transition hover:text-orange-600 dark:text-stone-100 dark:hover:text-orange-400 ${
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
														<span
															className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${badgeClass}`}
														>
															{feed.recommendation === "healthy" && <CheckCircle2 className="h-3 w-3" />}
															{feed.recommendation === "suggest_filter" && <Filter className="h-3 w-3" />}
															{feed.recommendation === "suggest_unsubscribe" && (
																<AlertTriangle className="h-3 w-3" />
															)}
															<span>{badgeText}</span>
														</span>
														{isHighDuplicateFeed && (
															<span
																title={`近 ${days} 天重复率 ${clampPercent(duplicateRate)}%（${duplicateCount}/${feed.article_count}）`}
																className="inline-flex items-center gap-1 rounded-md bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 tabular-nums dark:bg-rose-500/20 dark:text-rose-300"
															>
																<Layers className="h-3 w-3" />
																<span>高重复 {clampPercent(duplicateRate)}%</span>
															</span>
														)}
														{(feed.error_count > 0 || hasErrorDetail) &&
															(hasErrorDetail ? (
																<button
																	type="button"
																	onClick={() => toggleErrorPanel(feed.feed_id)}
																	aria-expanded={errorOpen}
																	className="inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-600 transition hover:bg-red-100 active:scale-[0.97] dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
																>
																	<AlertTriangle className="h-3 w-3" />
																	<span>
																		{feed.error_count > 0 ? `报错 ${feed.error_count} 次` : "抓取异常"}
																	</span>
																	<ChevronDown
																		className={`h-3 w-3 transition-transform duration-150 ${
																			errorOpen ? "rotate-180" : ""
																		}`}
																	/>
																</button>
															) : (
																<span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:bg-red-950/40 dark:text-red-300">
																	<AlertTriangle className="h-3 w-3" />
																	报错 {feed.error_count} 次
																</span>
															))}
													</div>

													<p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
														{feed.recommendation_reason}
													</p>

													{isHighDuplicateFeed && (
														<div className="mt-2 flex items-center gap-1.5 rounded-xl border border-rose-200/80 bg-rose-50/75 px-3 py-1.5 text-[11px] font-medium text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/35 dark:text-rose-200">
															<Layers className="h-3.5 w-3.5 shrink-0 text-rose-500" />
															<span>
																高重复源：重复率 {clampPercent(duplicateRate)}%（{duplicateCount}/{feed.article_count}
																），建议降级或退订
															</span>
														</div>
													)}

													{/* Expandable Last Error Panel */}
													{hasErrorDetail && errorOpen && (
														<div className="mt-2.5 rounded-xl border border-red-200/80 bg-red-50/70 px-3 py-2 text-[11px] text-red-800 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-200">
															<div className="flex items-center gap-1.5 font-semibold text-red-700 dark:text-red-300">
																<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
																<span>最近一次抓取错误</span>
															</div>
															<p className="mt-1 break-all font-mono text-[11px] leading-relaxed opacity-90">
																{feed.last_error}
															</p>
														</div>
													)}

													{/* Visual Ratio Progress Bars */}
													<div className="mt-3 flex flex-wrap gap-2.5">
														<MetricProgressBar
															label="4★+ 精选占比"
															ratio={feed.high_score_rate}
															detailText={
																feed.scored_count > 0
																	? `(${feed.high_score_count}/${feed.scored_count})`
																	: undefined
															}
															highThreshold={0.5}
															midThreshold={0.25}
														/>
														<MetricProgressBar
															label={(feed.exposed_count ?? 0) > 0 ? "曝光打开率" : "打开率"}
															ratio={
																(feed.exposed_count ?? 0) > 0
																	? (feed.exposure_open_rate ?? feed.open_rate)
																	: feed.article_count > 0
																		? feed.open_rate
																		: null
															}
															detailText={
																(feed.exposed_count ?? 0) > 0
																	? `(${feed.opened_count}/${feed.exposed_count})`
																	: feed.article_count > 0
																		? `(${feed.opened_count}/${feed.article_count})`
																		: undefined
															}
															highThreshold={0.35}
															midThreshold={0.15}
														/>
														{(duplicateCount > 0 || typeof feed.duplicate_rate === "number") && (
															<MetricProgressBar
																label="跨源重复率"
																ratio={feed.article_count > 0 ? duplicateRate : null}
																detailText={
																	feed.article_count > 0
																		? `(${duplicateCount}/${feed.article_count})`
																		: undefined
																}
																highThreshold={0.7}
																midThreshold={0.35}
																invert
															/>
														)}
													</div>

													{/* Secondary Compact Stats */}
													<div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-stone-600 tabular-nums dark:text-stone-400">
														<span>
															发文{" "}
															<strong className="text-stone-900 dark:text-stone-200">
																{feed.article_count}
															</strong>
														</span>
														<span>
															均分{" "}
															<strong className="text-stone-900 dark:text-stone-200">
																{feed.avg_score !== null ? `${feed.avg_score}★` : "—"}
															</strong>
														</span>
														{feed.starred_count > 0 && (
															<span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
																<Star className="h-3 w-3 fill-current" />
																{feed.starred_count}
															</span>
														)}
														{feed.disliked_count > 0 && (
															<span className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400">
																<ThumbsDown className="h-3 w-3" />
																{feed.disliked_count}
															</span>
														)}
														{feed.muted_count > 0 && (
															<span className="text-stone-400">规则拦截 {feed.muted_count}</span>
														)}
														{duplicateCount > 0 && (
															<span className={isHighDuplicateFeed ? "font-medium text-rose-600 dark:text-rose-400" : "text-stone-400"}>
																重复折叠 {duplicateCount}（{clampPercent(duplicateRate)}%）
															</span>
														)}
													</div>
												</div>
											</div>

											{/* Quick Actions */}
											<div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:pl-2">
												<div className="flex rounded-lg bg-stone-100 p-0.5 text-[11px] dark:bg-stone-800">
													{TIER_OPTIONS.map((opt) => {
														const active = feed.tier === opt.value;
														return (
															<button
																key={opt.value}
																type="button"
																disabled={busy}
																onClick={() => handleChangeTier(feed, opt.value)}
																className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition active:scale-[0.97] ${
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
													className="flex h-7 w-7 items-center justify-center rounded-lg border border-stone-200/80 text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] disabled:opacity-50 dark:border-stone-700 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
												>
													{feed.is_paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
												</button>
												<button
													type="button"
													disabled={busy}
													onClick={() => setPendingDeleteFeed(feed)}
													title="取消订阅"
													className="flex h-7 w-7 items-center justify-center rounded-lg border border-stone-200/80 text-stone-400 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 active:scale-[0.97] disabled:opacity-50 dark:border-stone-700 dark:hover:border-red-900 dark:hover:bg-red-950/40 dark:hover:text-red-400"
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

			{/* Confirm Dialog: Delete Feed */}
			<ConfirmDialog
				open={pendingDeleteFeed !== null}
				title={pendingDeleteFeed ? `取消订阅「${pendingDeleteFeed.title}」？` : "取消订阅？"}
				description="将删除该订阅源及其全部历史文章，此操作不可撤销。"
				confirmLabel="确认删除"
				cancelLabel="取消"
				destructive
				busy={deletingFeed}
				onConfirm={handleConfirmDeleteFeed}
				onCancel={() => {
					if (!deletingFeed) setPendingDeleteFeed(null);
				}}
			/>

			{/* Confirm Dialog: Batch Convert Suggested Feeds to Filter Tier */}
			<ConfirmDialog
				open={batchConfirmOpen}
				title={`批量将 ${suggestFilterCandidates.length} 个订阅源转为「仅精选」？`}
				description={batchDescription}
				confirmLabel="确认批量切换"
				cancelLabel="取消"
				busy={batchBusy}
				onConfirm={handleConfirmBatchFilter}
				onCancel={() => {
					if (!batchBusy) setBatchConfirmOpen(false);
				}}
			/>
		</main>
	);
}
