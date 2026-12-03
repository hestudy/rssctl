import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	BookOpen,
	Check,
	Clock,
	Copy,
	Download,
	Filter,
	Loader2,
	Mail,
	Plus,
	RotateCcw,
	Send,
	Sparkles,
	Trash2,
	Upload,
	X,
	Zap,
} from "lucide-react";
import { useState } from "react";
import type {
	AppSettings,
	DailyAiUsage,
	Feed,
	FeedTier,
	FilterRule,
	FilterRuleAction,
	FilterRuleField,
	FilterRuleMatchType,
	FilterRuleScope,
	Folder,
	FulltextMode,
	ProfileEvolutionSuggestion,
} from "../../shared/types";
import { api, type Capabilities, formatRelativeTime } from "../lib/api";

const FEED_TIER_OPTIONS: Array<{ value: FeedTier; label: string }> = [
	{ value: "core", label: "核心必读（全部文章优先进入主未读流）" },
	{ value: "normal", label: "普通订阅（默认，全部文章进入未读流）" },
	{ value: "filter", label: "仅看精选 / FOMO 池（仅 4★+ 或必看文章进主未读流）" },
];

const FETCH_INTERVAL_OPTIONS: Array<{ value: number; label: string }> = [
	{ value: 5, label: "每 5 分钟（极速快讯）" },
	{ value: 10, label: "每 10 分钟（高频快讯 / 论坛）" },
	{ value: 15, label: "每 15 分钟（较活跃资讯）" },
	{ value: 30, label: "每 30 分钟（默认）" },
	{ value: 60, label: "每 60 分钟（日常博客）" },
	{ value: 180, label: "每 3 小时（低频专栏）" },
];

function formatNextFetchEta(nextFetchAt: number | null | undefined): string {
	if (!nextFetchAt) return "等待下次 Cron";
	const diffSec = nextFetchAt - Math.floor(Date.now() / 1000);
	if (diffSec <= 60) return "即将抓取（下次 Cron）";
	const diffMin = Math.round(diffSec / 60);
	if (diffMin < 60) return `约 ${diffMin} 分钟后`;
	const hours = Math.floor(diffMin / 60);
	const remMin = diffMin % 60;
	return remMin > 0 ? `约 ${hours} 小时 ${remMin} 分钟后` : `约 ${hours} 小时后`;
}

const labelClass = "mb-1.5 block text-xs font-medium text-stone-600 dark:text-stone-300";
const inputClass =
	"h-10 w-full rounded-xl border border-stone-200/90 bg-stone-50/80 px-3.5 text-sm text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:bg-white focus:ring-2 focus:ring-orange-500/15 dark:border-stone-700/80 dark:bg-stone-800/80 dark:text-stone-100 dark:placeholder:text-stone-500 dark:focus:border-orange-500 dark:focus:bg-stone-900 dark:focus:ring-orange-500/20";
const checkboxBoxClass =
	"space-y-2.5 rounded-xl border border-stone-200/70 bg-stone-50/70 p-3.5 text-[13px] leading-snug text-stone-700 dark:border-stone-800/80 dark:bg-stone-800/50 dark:text-stone-300";
const primaryBtnClass =
	"flex h-9 items-center justify-center gap-1.5 rounded-xl bg-orange-500 px-4 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 disabled:opacity-50";
const secondaryBtnClass =
	"flex h-9 items-center justify-center rounded-xl px-4 text-xs font-semibold text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100";

function ModalShell({
	title,
	onClose,
	maxWidthClass = "max-w-lg",
	children,
}: {
	title: string;
	onClose: () => void;
	maxWidthClass?: string;
	children: React.ReactNode;
}) {
	return (
		<div
			className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-xs sm:items-center sm:p-4"
			onClick={onClose}
		>
			<div
				className={`safe-bottom max-h-[90dvh] w-full ${maxWidthClass} overflow-y-auto rounded-t-2xl border border-stone-200/80 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6 dark:border-stone-800 dark:bg-stone-900`}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="mb-5 flex items-center justify-between gap-3 border-b border-stone-100 pb-4 dark:border-stone-800/80">
					<h3 className="text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">{title}</h3>
					<button
						type="button"
						onClick={onClose}
						aria-label="关闭弹窗"
						className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
					>
						<X className="h-4 w-4" />
					</button>
				</div>
				{children}
			</div>
		</div>
	);
}

export function AddFeedModal({
	folders,
	onClose,
	onCreated,
	onNotify,
}: {
	folders: Folder[];
	onClose: () => void;
	onCreated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const [feedUrl, setFeedUrl] = useState("");
	const [title, setTitle] = useState("");
	const [folderId, setFolderId] = useState<string>("");
	const [tier, setTier] = useState<FeedTier>("normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>("auto");
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(30);
	const [aiEnabled, setAiEnabled] = useState(true);
	const [autoTranslate, setAutoTranslate] = useState(false);
	const [submitting, setSubmitting] = useState(false);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!feedUrl.trim()) return;
		setSubmitting(true);
		try {
			const res = await api.createFeed({
				feed_url: feedUrl.trim(),
				title: title.trim() || undefined,
				folder_id: folderId || null,
				tier,
				fulltext_mode: fulltextMode,
				fetch_interval_min: fetchIntervalMin,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
			});
			onNotify(
				res.refresh.status === "error"
					? `订阅已添加，但首次抓取报错：${res.refresh.error}`
					: `已订阅「${res.feed.title}」，拉取 ${res.refresh.insertedCount} 篇文章`,
				res.refresh.status === "error" ? "error" : "info",
			);
			onCreated();
			onClose();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "添加订阅失败", "error");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<ModalShell title="添加 RSS / Atom / JSON Feed" onClose={onClose}>
			<form onSubmit={handleSubmit} className="space-y-4">
				<div>
					<label className={labelClass}>Feed URL *</label>
					<input
						type="url"
						required
						autoFocus
						placeholder="https://blog.cloudflare.com/rss/"
						value={feedUrl}
						onChange={(e) => setFeedUrl(e.target.value)}
						className={inputClass}
					/>
				</div>

				<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
					<div>
						<label className={labelClass}>自定义名称（可选）</label>
						<input
							type="text"
							placeholder="留空自动识别"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							className={inputClass}
						/>
					</div>
					<div>
						<label className={labelClass}>分组</label>
						<select value={folderId} onChange={(e) => setFolderId(e.target.value)} className={inputClass}>
							<option value="">未分组</option>
							{folders.map((f) => (
								<option key={f.id} value={f.id}>
									{f.name}
								</option>
							))}
						</select>
					</div>
				</div>

				<div>
					<label className={labelClass}>阅读分层（降噪策略）</label>
					<select value={tier} onChange={(e) => setTier(e.target.value as FeedTier)} className={inputClass}>
						{FEED_TIER_OPTIONS.map((opt) => (
							<option key={opt.value} value={opt.value}>
								{opt.label}
							</option>
						))}
					</select>
				</div>

				<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
					<div>
						<label className={labelClass}>全文抓取策略</label>
						<select
							value={fulltextMode}
							onChange={(e) => setFulltextMode(e.target.value as FulltextMode)}
							className={inputClass}
						>
							<option value="auto">智能判断（摘要过短时抓全文）</option>
							<option value="always">总是抓取原文全文</option>
							<option value="browser">优先 Browser Run 渲染</option>
							<option value="off">关闭（仅保留 RSS 原生内容）</option>
						</select>
					</div>
					<div>
						<label className={labelClass}>基准抓取频率</label>
						<select
							value={fetchIntervalMin}
							onChange={(e) => setFetchIntervalMin(Number(e.target.value))}
							className={inputClass}
						>
							{FETCH_INTERVAL_OPTIONS.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{opt.label}
								</option>
							))}
						</select>
					</div>
				</div>

				<div className={checkboxBoxClass}>
					<label className="flex cursor-pointer items-start gap-2.5">
						<input
							type="checkbox"
							checked={aiEnabled}
							onChange={(e) => setAiEnabled(e.target.checked)}
							className="mt-0.5 accent-orange-500"
						/>
						<span>新文章入库自动生成 AI 摘要、中文标题与推荐度评分</span>
					</label>
					<label className="flex cursor-pointer items-start gap-2.5">
						<input
							type="checkbox"
							checked={autoTranslate}
							onChange={(e) => setAutoTranslate(e.target.checked)}
							className="mt-0.5 accent-orange-500"
						/>
						<span>自动翻译全文（建议仅对高价值英文精读源开启，以节省免费 AI 额度）</span>
					</label>
				</div>

				<div className="flex items-center justify-end gap-2.5 border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<button type="button" onClick={onClose} className={secondaryBtnClass}>
						取消
					</button>
					<button type="submit" disabled={submitting} className={primaryBtnClass}>
						{submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>订阅并拉取</span>
					</button>
				</div>
			</form>
		</ModalShell>
	);
}

export function EditFeedModal({
	feed,
	folders,
	onClose,
	onUpdated,
	onNotify,
}: {
	feed: Feed;
	folders: Folder[];
	onClose: () => void;
	onUpdated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const [title, setTitle] = useState(feed.title);
	const [folderId, setFolderId] = useState(feed.folder_id || "");
	const [tier, setTier] = useState<FeedTier>(feed.tier || "normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>(feed.fulltext_mode);
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(feed.fetch_interval_min || 30);
	const [aiEnabled, setAiEnabled] = useState(feed.ai_summary_enabled === 1);
	const [autoTranslate, setAutoTranslate] = useState(feed.auto_translate === 1);
	const [isPaused, setIsPaused] = useState(feed.is_paused === 1);
	const [saving, setSaving] = useState(false);
	const [resyncing, setResyncing] = useState(false);

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		setSaving(true);
		try {
			await api.updateFeed(feed.id, {
				title,
				folder_id: folderId || null,
				tier,
				fulltext_mode: fulltextMode,
				...(feed.type === "rss" ? { fetch_interval_min: fetchIntervalMin } : {}),
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				is_paused: isPaused,
			});
			onNotify("订阅源设置已保存");
			onUpdated();
			onClose();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "保存失败", "error");
		} finally {
			setSaving(false);
		}
	};

	const handleResyncRss = async () => {
		if (!confirm("将跳过缓存重新拉取 RSS，并用 RSS 原生正文覆盖该源当前在列文章（保留已读与收藏状态），确认继续？")) {
			return;
		}
		setResyncing(true);
		try {
			await api.updateFeed(feed.id, {
				title,
				folder_id: folderId || null,
				tier,
				fulltext_mode: fulltextMode,
				fetch_interval_min: fetchIntervalMin,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				is_paused: isPaused,
			});
			const { result } = await api.refreshFeed(feed.id, {
				force: true,
				overwriteExisting: true,
				skipFulltext: true,
			});
			if (result.status === "error") {
				onNotify(`重拉 RSS 失败：${result.error}`, "error");
			} else {
				const updated = result.updatedCount ?? 0;
				onNotify(`已恢复更新 ${updated} 篇、新增 ${result.insertedCount} 篇文章（已同步保存设置）`);
				onUpdated();
				onClose();
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "重拉 RSS 失败", "error");
		} finally {
			setResyncing(false);
		}
	};

	const handleDelete = async () => {
		if (!confirm(`确定删除订阅源「${feed.title}」及其全部文章？`)) return;
		await api.deleteFeed(feed.id);
		onNotify("已取消订阅");
		onUpdated();
		onClose();
	};

	return (
		<ModalShell title={`编辑订阅源 · ${feed.type === "newsletter" ? "Newsletter" : "RSS"}`} onClose={onClose}>
			<form onSubmit={handleSave} className="space-y-4">
				<div className="rounded-xl border border-stone-200/70 bg-stone-50 px-3.5 py-2.5 font-mono text-xs break-all text-stone-500 dark:border-stone-800 dark:bg-stone-800/70 dark:text-stone-400">
					{feed.feed_url}
				</div>

				{feed.last_error && (
					<div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs leading-relaxed text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
						最近错误（连续 {feed.error_count} 次）：{feed.last_error}
					</div>
				)}

				<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
					<div>
						<label className={labelClass}>名称</label>
						<input type="text" value={title} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
					</div>
					<div>
						<label className={labelClass}>分组</label>
						<select value={folderId} onChange={(e) => setFolderId(e.target.value)} className={inputClass}>
							<option value="">未分组</option>
							{folders.map((f) => (
								<option key={f.id} value={f.id}>
									{f.name}
								</option>
							))}
						</select>
					</div>
				</div>

				<div>
					<label className={labelClass}>阅读分层（降噪策略）</label>
					<select value={tier} onChange={(e) => setTier(e.target.value as FeedTier)} className={inputClass}>
						{FEED_TIER_OPTIONS.map((opt) => (
							<option key={opt.value} value={opt.value}>
								{opt.label}
							</option>
						))}
					</select>
				</div>

				{feed.type === "rss" && (
					<>
						<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
							<div>
								<label className={labelClass}>全文抓取策略</label>
								<select
									value={fulltextMode}
									onChange={(e) => setFulltextMode(e.target.value as FulltextMode)}
									className={inputClass}
								>
									<option value="auto">智能判断</option>
									<option value="always">总是抓取原文全文</option>
									<option value="browser">优先 Browser Run 渲染</option>
									<option value="off">关闭</option>
								</select>
							</div>
							<div>
								<label className={labelClass}>基准抓取频率</label>
								<select
									value={fetchIntervalMin}
									onChange={(e) => setFetchIntervalMin(Number(e.target.value))}
									className={inputClass}
								>
									{!FETCH_INTERVAL_OPTIONS.some((opt) => opt.value === fetchIntervalMin) && (
										<option value={fetchIntervalMin}>每 {fetchIntervalMin} 分钟</option>
									)}
									{FETCH_INTERVAL_OPTIONS.map((opt) => (
										<option key={opt.value} value={opt.value}>
											{opt.label}
										</option>
									))}
								</select>
							</div>
						</div>
						<p className="-mt-1.5 text-[11px] leading-relaxed text-stone-500 dark:text-stone-400">
							上次抓取：{feed.last_fetched_at ? formatRelativeTime(feed.last_fetched_at) : "尚未抓取"} · 下次计划：
							{isPaused ? "已暂停" : formatNextFetchEta(feed.next_fetch_at)}（连续无更新将自动退避以节省额度）
						</p>
					</>
				)}

				<div className={checkboxBoxClass}>
					<label className="flex cursor-pointer items-center gap-2.5">
						<input
							type="checkbox"
							checked={aiEnabled}
							onChange={(e) => setAiEnabled(e.target.checked)}
							className="accent-orange-500"
						/>
						<span>开启入库自动 AI 摘要</span>
					</label>
					<label className="flex cursor-pointer items-center gap-2.5">
						<input
							type="checkbox"
							checked={autoTranslate}
							onChange={(e) => setAutoTranslate(e.target.checked)}
							className="accent-orange-500"
						/>
						<span>开启入库自动全文翻译</span>
					</label>
					<label className="flex cursor-pointer items-center gap-2.5">
						<input
							type="checkbox"
							checked={isPaused}
							onChange={(e) => setIsPaused(e.target.checked)}
							className="accent-orange-500"
						/>
						<span>暂停定时抓取</span>
					</label>
				</div>

				{feed.type === "rss" && (
					<div className="flex items-center justify-between gap-3 rounded-xl border border-stone-200/70 bg-stone-50/70 p-3.5 dark:border-stone-800/80 dark:bg-stone-800/40">
						<div className="min-w-0">
							<div className="text-xs font-semibold text-stone-800 dark:text-stone-200">修复异常正文</div>
							<p className="mt-0.5 text-[11px] leading-relaxed text-stone-500 dark:text-stone-400">
								跳过缓存重拉 RSS，用 RSS 原生正文覆盖已有文章（保留已读和收藏状态）。
							</p>
						</div>
						<button
							type="button"
							onClick={handleResyncRss}
							disabled={resyncing || saving}
							className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-stone-200/90 bg-white px-3 text-xs font-medium text-stone-700 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:border-orange-500/50 dark:hover:text-orange-400"
						>
							{resyncing ? <Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" /> : <RotateCcw className="h-3.5 w-3.5" />}
							<span>重拉 RSS 原文</span>
						</button>
					</div>
				)}

				<div className="flex items-center justify-between border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<button
						type="button"
						onClick={handleDelete}
						className="flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-red-600 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
					>
						<Trash2 className="h-3.5 w-3.5" />
						<span>取消订阅</span>
					</button>
					<div className="flex items-center gap-2.5">
						<button type="button" onClick={onClose} className={secondaryBtnClass}>
							取消
						</button>
						<button type="submit" disabled={saving} className={primaryBtnClass}>
							{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
							<span>保存</span>
						</button>
					</div>
				</div>
			</form>
		</ModalShell>
	);
}

export function FolderPolicyModal({
	folder,
	feeds,
	onClose,
	onUpdated,
	onNotify,
}: {
	folder: Folder;
	feeds: Feed[];
	onClose: () => void;
	onUpdated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const aiCount = feeds.filter((f) => f.ai_summary_enabled === 1).length;
	const fulltextCount = feeds.filter((f) => f.fulltext_mode !== "off").length;
	const filterTierCount = feeds.filter((f) => f.tier === "filter").length;
	const isAllFastNews = feeds.length > 0 && aiCount === 0 && fulltextCount === 0;
	const isAllFilter = feeds.length > 0 && filterTierCount === feeds.length;
	const defaultInterval =
		feeds.length > 0 && feeds.every((f) => f.fetch_interval_min === feeds[0].fetch_interval_min)
			? feeds[0].fetch_interval_min
			: isAllFastNews
				? 10
				: 30;

	const [tier, setTier] = useState<FeedTier>(isAllFilter ? "filter" : "normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>(isAllFastNews ? "off" : "auto");
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(defaultInterval);
	const [aiEnabled, setAiEnabled] = useState(!isAllFastNews);
	const [autoTranslate, setAutoTranslate] = useState(false);
	const [saving, setSaving] = useState(false);

	const applyPolicy = async (
		payload: {
			tier?: FeedTier;
			fulltext_mode: FulltextMode;
			ai_summary_enabled: boolean;
			auto_translate: boolean;
			fetch_interval_min: number;
		},
		label: string,
	) => {
		setSaving(true);
		try {
			const res = await api.updateFolderPolicy(folder.id, payload);
			onNotify(`已对「${folder.name}」的 ${res.updatedFeeds} 个源应用${label}`);
			onUpdated();
			onClose();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "批量更新失败", "error");
		} finally {
			setSaving(false);
		}
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		await applyPolicy(
			{
				tier,
				fulltext_mode: fulltextMode,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				fetch_interval_min: fetchIntervalMin,
			},
			"自定义策略",
		);
	};

	return (
		<ModalShell title={`分组批量策略 · ${folder.name}`} onClose={onClose} maxWidthClass="max-w-xl">
			<div className="space-y-4">
				<div className="rounded-xl border border-stone-200/70 bg-stone-50/80 px-3.5 py-2.5 text-xs text-stone-600 dark:border-stone-800 dark:bg-stone-800/50 dark:text-stone-400">
					当前共 <strong className="text-stone-900 dark:text-stone-100">{feeds.length}</strong> 个订阅源 ·{" "}
					{filterTierCount} 个仅看精选 · {aiCount} 个开启自动摘要 · {fulltextCount} 个开启自动全文
				</div>

				{/* One-click Presets */}
				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
					<button
						type="button"
						disabled={saving || feeds.length === 0}
						onClick={() =>
							applyPolicy(
								{
									tier: "filter",
									fulltext_mode: "auto",
									ai_summary_enabled: true,
									auto_translate: false,
									fetch_interval_min: 60,
								},
								"精选池模式（仅 4★+ 进主未读流）",
							)
						}
						className="flex flex-col items-start gap-1 rounded-xl border border-emerald-200/90 bg-emerald-50/60 p-3.5 text-left transition hover:border-emerald-400 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-950/20 dark:hover:border-emerald-400/60"
					>
						<span className="flex items-center gap-1.5 text-xs font-bold text-emerald-800 dark:text-emerald-300">
							<Filter className="h-3.5 w-3.5" />
							<span>一键精选池模式</span>
						</span>
						<span className="text-[11px] leading-relaxed text-emerald-900/75 dark:text-emerald-200/75">
							专治 FOMO 噪音分组：全组设为「仅看精选」，AI 评分 ≥ 4★ 或必看文章才进主未读流。
						</span>
					</button>

					<button
						type="button"
						disabled={saving || feeds.length === 0}
						onClick={() =>
							applyPolicy(
								{
									tier: "normal",
									fulltext_mode: "off",
									ai_summary_enabled: false,
									auto_translate: false,
									fetch_interval_min: 10,
								},
								"快讯模式（10 分钟高频 + 省额度）",
							)
						}
						className="flex flex-col items-start gap-1 rounded-xl border border-amber-200/90 bg-amber-50/60 p-3.5 text-left transition hover:border-amber-400 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-950/20 dark:hover:border-amber-400/60"
					>
						<span className="flex items-center gap-1.5 text-xs font-bold text-amber-800 dark:text-amber-300">
							<Zap className="h-3.5 w-3.5" />
							<span>一键快讯模式</span>
						</span>
						<span className="text-[11px] leading-relaxed text-amber-900/75 dark:text-amber-200/75">
							每 10 分钟高频拉取，关闭自动全文与单篇摘要（跳过 Workflow），外文标题批量翻译。
						</span>
					</button>

					<button
						type="button"
						disabled={saving || feeds.length === 0}
						onClick={() =>
							applyPolicy(
								{
									tier: "core",
									fulltext_mode: "auto",
									ai_summary_enabled: true,
									auto_translate: false,
									fetch_interval_min: 30,
								},
								"核心精读模式",
							)
						}
						className="flex flex-col items-start gap-1 rounded-xl border border-stone-200/90 bg-stone-50/80 p-3.5 text-left transition hover:border-orange-400 hover:bg-orange-50/40 disabled:opacity-50 dark:border-stone-700/80 dark:bg-stone-800/60 dark:hover:border-orange-500/60"
					>
						<span className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
							<BookOpen className="h-3.5 w-3.5 text-orange-500" />
							<span>一键核心精读模式</span>
						</span>
						<span className="text-[11px] leading-relaxed text-stone-500 dark:text-stone-400">
							全组设为「核心必读」，每 30 分钟抓取，开启智能全文抓取与自动 AI 摘要。
						</span>
					</button>
				</div>

				{/* Custom Fine-tuning */}
				<form onSubmit={handleSubmit} className="space-y-4 border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<div>
						<label className={labelClass}>阅读分层（全组应用）</label>
						<select value={tier} onChange={(e) => setTier(e.target.value as FeedTier)} className={inputClass}>
							{FEED_TIER_OPTIONS.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{opt.label}
								</option>
							))}
						</select>
					</div>

					<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
						<div>
							<label className={labelClass}>全文抓取策略（全组应用）</label>
							<select
								value={fulltextMode}
								onChange={(e) => setFulltextMode(e.target.value as FulltextMode)}
								className={inputClass}
							>
								<option value="auto">智能判断（摘要过短时抓全文）</option>
								<option value="always">总是抓取原文全文</option>
								<option value="browser">优先 Browser Run 渲染</option>
								<option value="off">关闭（仅保留 RSS 原生内容）</option>
							</select>
						</div>
						<div>
							<label className={labelClass}>基准抓取频率（全组应用）</label>
							<select
								value={fetchIntervalMin}
								onChange={(e) => setFetchIntervalMin(Number(e.target.value))}
								className={inputClass}
							>
								{!FETCH_INTERVAL_OPTIONS.some((opt) => opt.value === fetchIntervalMin) && (
									<option value={fetchIntervalMin}>每 {fetchIntervalMin} 分钟</option>
								)}
								{FETCH_INTERVAL_OPTIONS.map((opt) => (
									<option key={opt.value} value={opt.value}>
										{opt.label}
									</option>
								))}
							</select>
						</div>
					</div>

					<div className={checkboxBoxClass}>
						<label className="flex cursor-pointer items-center gap-2.5">
							<input
								type="checkbox"
								checked={aiEnabled}
								onChange={(e) => setAiEnabled(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动 AI 摘要</span>
						</label>
						<label className="flex cursor-pointer items-center gap-2.5">
							<input
								type="checkbox"
								checked={autoTranslate}
								onChange={(e) => setAutoTranslate(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动全文翻译</span>
						</label>
					</div>

					<div className="flex items-center justify-end gap-2.5 border-t border-stone-100 pt-4 dark:border-stone-800/80">
						<button type="button" onClick={onClose} className={secondaryBtnClass}>
							取消
						</button>
						<button type="submit" disabled={saving || feeds.length === 0} className={primaryBtnClass}>
							{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
							<span>批量保存</span>
						</button>
					</div>
				</form>
			</div>
		</ModalShell>
	);
}

export function OpmlModal({
	onClose,
	onImported,
	onNotify,
}: {
	onClose: () => void;
	onImported: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const [xmlText, setXmlText] = useState("");
	const [importing, setImporting] = useState(false);

	const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;
		const content = await file.text();
		setXmlText(content);
	};

	const handleImport = async () => {
		if (!xmlText.trim()) return;
		setImporting(true);
		try {
			const res = await api.importOpml(xmlText);
			onNotify(`导入完成：新增 ${res.imported} 个订阅源，跳过 ${res.skipped} 个，后台已开始拉取`);
			onImported();
			onClose();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "OPML 导入失败", "error");
		} finally {
			setImporting(false);
		}
	};

	return (
		<ModalShell title="OPML 导入与导出" onClose={onClose}>
			<div className="space-y-5">
				<div className="flex items-center justify-between gap-4 rounded-xl border border-stone-200/80 bg-stone-50/80 p-4 dark:border-stone-800 dark:bg-stone-800/50">
					<div className="min-w-0">
						<p className="text-[13px] font-semibold text-stone-800 dark:text-stone-100">导出当前订阅</p>
						<p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">下载标准 OPML 2.0 文件作为备份</p>
					</div>
					<a
						href="/api/opml/export"
						download="cf-rss-subscriptions.opml"
						className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 text-xs font-semibold text-stone-700 shadow-2xs transition hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
					>
						<Download className="h-3.5 w-3.5" />
						<span>导出 OPML</span>
					</a>
				</div>

				<div>
					<div className="mb-1.5 flex items-center justify-between">
						<span className="text-xs font-medium text-stone-600 dark:text-stone-300">导入 OPML 文件或粘贴 XML</span>
						<label className="flex cursor-pointer items-center gap-1 text-xs font-medium text-orange-600 transition hover:text-orange-700 hover:underline dark:text-orange-400">
							<Upload className="h-3.5 w-3.5" />
							<span>选择文件</span>
							<input type="file" accept=".opml,.xml,text/xml" onChange={handleFile} className="hidden" />
						</label>
					</div>
					<textarea
						rows={7}
						value={xmlText}
						onChange={(e) => setXmlText(e.target.value)}
						placeholder='<opml version="2.0"><body>...</body></opml>'
						className="w-full rounded-xl border border-stone-200/90 bg-stone-50/80 p-3.5 font-mono text-xs leading-relaxed text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:bg-white focus:ring-2 focus:ring-orange-500/15 dark:border-stone-700/80 dark:bg-stone-800/80 dark:text-stone-100 dark:focus:border-orange-500 dark:focus:bg-stone-900 dark:focus:ring-orange-500/20"
					/>
				</div>

				<div className="flex items-center justify-end gap-2.5 border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<button type="button" onClick={onClose} className={secondaryBtnClass}>
						关闭
					</button>
					<button
						type="button"
						onClick={handleImport}
						disabled={importing || !xmlText.trim()}
						className={primaryBtnClass}
					>
						{importing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>开始导入</span>
					</button>
				</div>
			</div>
		</ModalShell>
	);
}

type SettingsTab = "noise" | "ai" | "newsletter";

const RULE_FIELD_LABELS: Record<FilterRuleField, string> = {
	title: "标题",
	content: "正文摘要",
	author: "作者",
	url: "链接",
	any: "全部字段",
};

export function SettingsModal({
	settings,
	dailyAiUsage,
	capabilities,
	folders,
	feeds,
	onClose,
	onSaved,
	onNewsletterSimulated,
	onNotify,
}: {
	settings: AppSettings;
	dailyAiUsage?: DailyAiUsage;
	capabilities: Capabilities;
	folders: Folder[];
	feeds: Feed[];
	onClose: () => void;
	onSaved: () => void;
	onNewsletterSimulated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const queryClient = useQueryClient();
	const [activeTab, setActiveTab] = useState<SettingsTab>("noise");
	const [form, setForm] = useState<AppSettings>(settings);
	const [saving, setSaving] = useState(false);
	const [simulating, setSimulating] = useState(false);
	const [copied, setCopied] = useState(false);

	// Profile evolution state
	const [evolving, setEvolving] = useState(false);
	const [evolution, setEvolution] = useState<ProfileEvolutionSuggestion | null>(null);

	// Auto decay manual trigger state
	const [runningDecay, setRunningDecay] = useState(false);

	// Filter rules state
	const rulesQuery = useQuery({
		queryKey: ["filter-rules"],
		queryFn: api.getRules,
	});
	const [ruleName, setRuleName] = useState("");
	const [ruleAction, setRuleAction] = useState<FilterRuleAction>("mute");
	const [ruleScope, setRuleScope] = useState<FilterRuleScope>("global");
	const [ruleTargetId, setRuleTargetId] = useState("");
	const [ruleField, setRuleField] = useState<FilterRuleField>("title");
	const [ruleMatchType, setRuleMatchType] = useState<FilterRuleMatchType>("keyword");
	const [rulePattern, setRulePattern] = useState("");
	const [addingRule, setAddingRule] = useState(false);
	const [applyingRules, setApplyingRules] = useState(false);

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		setSaving(true);
		try {
			await api.updateSettings(form);
			onNotify("全局设置已保存");
			onSaved();
			onClose();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "保存失败", "error");
		} finally {
			setSaving(false);
		}
	};

	const handleEvolveProfile = async () => {
		setEvolving(true);
		try {
			const { suggestion } = await api.evolveProfile();
			setEvolution(suggestion);
			onNotify("已生成兴趣画像建议，请预览确认");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "提炼画像失败", "error");
		} finally {
			setEvolving(false);
		}
	};

	const handleAdoptEvolution = () => {
		if (!evolution) return;
		setForm((prev) => ({
			...prev,
			interest_topics: evolution.suggested_interest_topics,
			avoid_topics: evolution.suggested_avoid_topics,
		}));
		setEvolution(null);
		onNotify("已填入表单，点击下方「保存设置」即可生效");
	};

	const handleRunDecayNow = async () => {
		setRunningDecay(true);
		try {
			const { result } = await api.runAutoDecay();
			onNotify(
				result.archivedCount > 0
					? `已清理 ${result.archivedCount} 篇超过 ${result.cutoffHours} 小时且 ≤ ${result.maxScore}★ 的未读文章`
					: "当前没有需要衰减清理的过期低分未读文章",
			);
			onSaved();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "清理失败", "error");
		} finally {
			setRunningDecay(false);
		}
	};

	const handleCreateRule = async () => {
		if (!ruleName.trim() || !rulePattern.trim()) {
			onNotify("请填写规则名称与匹配词/正则", "error");
			return;
		}
		if (ruleScope !== "global" && !ruleTargetId) {
			onNotify("请选择规则作用的分组或订阅源", "error");
			return;
		}
		setAddingRule(true);
		try {
			await api.createRule({
				name: ruleName.trim(),
				action: ruleAction,
				scope: ruleScope,
				target_id: ruleScope === "global" ? null : ruleTargetId,
				field: ruleField,
				match_type: ruleMatchType,
				pattern: rulePattern.trim(),
			});
			setRuleName("");
			setRulePattern("");
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
			onNotify("过滤规则已添加");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "添加规则失败", "error");
		} finally {
			setAddingRule(false);
		}
	};

	const handleAddStarterNoisePreset = async () => {
		setAddingRule(true);
		try {
			await api.createRule({
				name: "常见营销/早晚报噪音词",
				action: "mute",
				scope: "global",
				field: "title",
				match_type: "keyword",
				pattern: "促销|抽奖|赞助|广告|推广|招聘|早报|晚报|午报|优惠券|限时特惠",
			});
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
			onNotify("已添加常见噪音屏蔽规则");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "添加预设失败", "error");
		} finally {
			setAddingRule(false);
		}
	};

	const handleToggleRule = async (rule: FilterRule) => {
		try {
			await api.updateRule(rule.id, { is_enabled: rule.is_enabled !== 1 });
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "切换规则状态失败", "error");
		}
	};

	const handleDeleteRule = async (rule: FilterRule) => {
		try {
			await api.deleteRule(rule.id);
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
			onNotify(`已删除规则「${rule.name}」`);
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "删除规则失败", "error");
		}
	};

	const handleApplyRules = async () => {
		setApplyingRules(true);
		try {
			const { result } = await api.applyRules(7);
			onNotify(`已扫描近 7 天 ${result.scanned} 篇文章：新屏蔽 ${result.muted} 篇，新标记必看 ${result.boosted} 篇`);
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
			onSaved();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "应用规则失败", "error");
		} finally {
			setApplyingRules(false);
		}
	};

	const handleSimulateNewsletter = async () => {
		setSimulating(true);
		try {
			const { result } = await api.simulateNewsletter();
			onNotify(`模拟 Newsletter 已入库：「${result.title}」`);
			onNewsletterSimulated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "模拟失败", "error");
		} finally {
			setSimulating(false);
		}
	};

	const copyAddress = async () => {
		await navigator.clipboard.writeText(form.newsletter_address);
		setCopied(true);
		setTimeout(() => setCopied(false), 1800);
	};

	const formatRuleScope = (rule: FilterRule) => {
		if (rule.scope === "global") return "全局";
		if (rule.scope === "folder") {
			const f = folders.find((item) => item.id === rule.target_id);
			return `分组:${f?.name || "已删除"}`;
		}
		const fd = feeds.find((item) => item.id === rule.target_id);
		return `源:${fd?.title || "已删除"}`;
	};

	const rules = rulesQuery.data?.rules ?? [];

	return (
		<ModalShell title="阅读器设置 · 兴趣降噪、AI 与邮件" onClose={onClose} maxWidthClass="max-w-2xl">
			{/* Tab Switcher */}
			<div className="mb-5 grid grid-cols-3 gap-1 rounded-xl bg-stone-100 p-1 text-xs dark:bg-stone-800/80">
				{(
					[
						["noise", "兴趣与降噪"],
						["ai", "AI 与翻译"],
						["newsletter", "邮件接入"],
					] as Array<[SettingsTab, string]>
				).map(([id, label]) => (
					<button
						key={id}
						type="button"
						onClick={() => setActiveTab(id)}
						className={`h-8 rounded-lg font-semibold transition ${
							activeTab === id
								? "bg-white text-stone-900 shadow-2xs dark:bg-stone-700 dark:text-stone-100"
								: "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
						}`}
					>
						{label}
					</button>
				))}
			</div>

			<form onSubmit={handleSave} className="space-y-5">
				{activeTab === "noise" && (
					<div className="space-y-5">
						{/* 1. Personal Interest Profile */}
						<div className="space-y-3 rounded-xl border border-orange-200/80 bg-orange-50/40 p-4 dark:border-orange-500/25 dark:bg-orange-950/15">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div>
									<div className="flex items-center gap-1.5 text-xs font-bold text-orange-800 dark:text-orange-300">
										<Sparkles className="h-3.5 w-3.5" />
										<span>个人兴趣画像（直接影响 AI 推荐度评分）</span>
									</div>
									<p className="mt-0.5 text-[11px] text-orange-900/70 dark:text-orange-200/70">
										同样一次 AI 摘要调用，会按你的关注/屏蔽偏好打分，让 4★+ 精选真正符合你的口味。
									</p>
								</div>
								<button
									type="button"
									onClick={handleEvolveProfile}
									disabled={evolving}
									className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white transition hover:bg-orange-600 disabled:opacity-50"
								>
									{evolving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
									<span>从 ⭐ / 👎 反馈 AI 提炼</span>
								</button>
							</div>

							{evolution && (
								<div className="space-y-2 rounded-xl border border-orange-200 bg-white p-3 text-xs dark:border-orange-500/30 dark:bg-stone-900">
									<div className="flex items-center justify-between gap-2">
										<span className="font-semibold text-stone-800 dark:text-stone-100">
											AI 画像建议（{evolution.positive_count} 正向 / {evolution.negative_count} 负向）
										</span>
										<button
											type="button"
											onClick={() => setEvolution(null)}
											className="text-stone-400 hover:text-stone-700"
										>
											取消
										</button>
									</div>
									<p className="text-[11px] leading-relaxed text-stone-600 dark:text-stone-300">
										{evolution.reasoning}
									</p>
									<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
										<div className="rounded-lg bg-emerald-50/70 p-2 dark:bg-emerald-950/30">
											<div className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">建议关注</div>
											<div className="mt-0.5 text-[11px] text-stone-700 dark:text-stone-200">
												{evolution.suggested_interest_topics}
											</div>
										</div>
										<div className="rounded-lg bg-rose-50/70 p-2 dark:bg-rose-950/30">
											<div className="text-[11px] font-semibold text-rose-800 dark:text-rose-300">建议屏蔽</div>
											<div className="mt-0.5 text-[11px] text-stone-700 dark:text-stone-200">
												{evolution.suggested_avoid_topics}
											</div>
										</div>
									</div>
									<div className="flex justify-end">
										<button
											type="button"
											onClick={handleAdoptEvolution}
											className="flex h-7 items-center gap-1 rounded-lg bg-emerald-600 px-3 text-[11px] font-semibold text-white hover:bg-emerald-700"
										>
											<Check className="h-3 w-3" />
											<span>采纳填入下方</span>
										</button>
									</div>
								</div>
							)}

							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div>
									<label className={labelClass}>我想看什么（高分加权）</label>
									<textarea
										rows={3}
										value={form.interest_topics}
										onChange={(e) => setForm({ ...form, interest_topics: e.target.value })}
										placeholder="例如：AI Agent、分布式系统、前端工程化、独立开发、深度商业与投资思考"
										className="w-full rounded-xl border border-stone-200/90 bg-white p-3 text-xs leading-relaxed text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:ring-2 focus:ring-orange-500/15 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100"
									/>
								</div>
								<div>
									<label className={labelClass}>我明确不想看什么（压至 1~2★）</label>
									<textarea
										rows={3}
										value={form.avoid_topics}
										onChange={(e) => setForm({ ...form, avoid_topics: e.target.value })}
										placeholder="例如：明星娱乐、电商促销、招聘广告、纯发布会通稿、标题党情绪文"
										className="w-full rounded-xl border border-stone-200/90 bg-white p-3 text-xs leading-relaxed text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:ring-2 focus:ring-orange-500/15 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100"
									/>
								</div>
							</div>
						</div>

						{/* 2. Pre-ingest Filter Rules */}
						<div className="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div>
									<div className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
										<Filter className="h-3.5 w-3.5 text-orange-500" />
										<span>入库前规则过滤器（零 AI 成本降噪）</span>
									</div>
									<p className="mt-0.5 text-[11px] text-stone-500 dark:text-stone-400">
										屏蔽规则命中后直接静默并跳过 AI；必看规则优先级高于屏蔽，且无视「仅看精选」限制直达未读流。
									</p>
								</div>
								<div className="flex items-center gap-1.5">
									{rules.length === 0 && (
										<button
											type="button"
											onClick={handleAddStarterNoisePreset}
											disabled={addingRule}
											className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 hover:border-orange-300 hover:text-orange-600 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
										>
											<Plus className="h-3 w-3" />
											<span>常见噪音词预设</span>
										</button>
									)}
									<button
										type="button"
										onClick={handleApplyRules}
										disabled={applyingRules || rules.length === 0}
										className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 hover:border-orange-300 hover:text-orange-600 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
									>
										{applyingRules && <Loader2 className="h-3 w-3 animate-spin" />}
										<span>应用到近 7 天文章</span>
									</button>
								</div>
							</div>

							{/* Existing Rules List */}
							{rules.length > 0 && (
								<div className="space-y-1.5">
									{rules.map((rule) => (
										<div
											key={rule.id}
											className={`flex items-center justify-between gap-2 rounded-lg border bg-white px-3 py-2 text-xs dark:bg-stone-900/90 ${
												rule.is_enabled === 1
													? "border-stone-200/80 dark:border-stone-700/80"
													: "border-stone-200/50 opacity-55 dark:border-stone-800"
											}`}
										>
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
															rule.action === "boost"
																? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
																: "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300"
														}`}
													>
														{rule.action === "boost" ? "必看" : "屏蔽"}
													</span>
													<span className="font-semibold text-stone-800 dark:text-stone-100">{rule.name}</span>
													<span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-500 dark:bg-stone-800 dark:text-stone-400">
														{formatRuleScope(rule)} · {RULE_FIELD_LABELS[rule.field]} ·{" "}
														{rule.match_type === "regex" ? "正则" : "关键词"}
													</span>
													<span className="text-[10px] text-stone-400 tabular-nums">命中 {rule.match_count}</span>
												</div>
												<div className="mt-0.5 truncate font-mono text-[11px] text-stone-500 dark:text-stone-400">
													{rule.pattern}
												</div>
											</div>
											<div className="flex shrink-0 items-center gap-1.5">
												<input
													type="checkbox"
													checked={rule.is_enabled === 1}
													onChange={() => handleToggleRule(rule)}
													title="启用/停用规则"
													className="accent-orange-500"
												/>
												<button
													type="button"
													onClick={() => handleDeleteRule(rule)}
													title="删除规则"
													className="flex h-6 w-6 items-center justify-center rounded text-stone-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
												>
													<Trash2 className="h-3.5 w-3.5" />
												</button>
											</div>
										</div>
									))}
								</div>
							)}

							{/* Add New Rule Inline Box */}
							<div className="space-y-2.5 rounded-xl border border-dashed border-stone-300/90 bg-white/80 p-3 dark:border-stone-700 dark:bg-stone-900/60">
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
									<input
										type="text"
										placeholder="规则名称（如：屏蔽软文）"
										value={ruleName}
										onChange={(e) => setRuleName(e.target.value)}
										className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2.5 text-xs text-stone-900 outline-none focus:border-orange-400 focus:bg-white dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
									/>
									<select
										value={ruleAction}
										onChange={(e) => setRuleAction(e.target.value as FilterRuleAction)}
										className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
									>
										<option value="mute">屏蔽（跳过 AI 并静默）</option>
										<option value="boost">必看（高亮直达未读流）</option>
									</select>
									<select
										value={ruleField}
										onChange={(e) => setRuleField(e.target.value as FilterRuleField)}
										className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
									>
										<option value="title">匹配：标题</option>
										<option value="any">匹配：全部字段</option>
										<option value="content">匹配：正文摘要</option>
										<option value="author">匹配：作者</option>
										<option value="url">匹配：链接</option>
									</select>
								</div>

								<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
									<select
										value={ruleScope}
										onChange={(e) => {
											setRuleScope(e.target.value as FilterRuleScope);
											setRuleTargetId("");
										}}
										className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
									>
										<option value="global">作用域：全局</option>
										<option value="folder">作用域：指定分组</option>
										<option value="feed">作用域：指定订阅源</option>
									</select>

									{ruleScope === "folder" ? (
										<select
											value={ruleTargetId}
											onChange={(e) => setRuleTargetId(e.target.value)}
											className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
										>
											<option value="">选择分组…</option>
											{folders.map((f) => (
												<option key={f.id} value={f.id}>
													{f.name}
												</option>
											))}
										</select>
									) : ruleScope === "feed" ? (
										<select
											value={ruleTargetId}
											onChange={(e) => setRuleTargetId(e.target.value)}
											className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
										>
											<option value="">选择订阅源…</option>
											{feeds.map((fd) => (
												<option key={fd.id} value={fd.id}>
													{fd.title}
												</option>
											))}
										</select>
									) : (
										<select
											value={ruleMatchType}
											onChange={(e) => setRuleMatchType(e.target.value as FilterRuleMatchType)}
											className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
										>
											<option value="keyword">关键词（用 | 分隔多个）</option>
											<option value="regex">正则表达式（忽略大小写）</option>
										</select>
									)}

									{ruleScope !== "global" ? (
										<select
											value={ruleMatchType}
											onChange={(e) => setRuleMatchType(e.target.value as FilterRuleMatchType)}
											className="h-8 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2 text-xs text-stone-900 outline-none dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
										>
											<option value="keyword">关键词（| 分隔）</option>
											<option value="regex">正则表达式</option>
										</select>
									) : (
										<div />
									)}
								</div>

								<div className="flex items-center gap-2">
									<input
										type="text"
										placeholder={
											ruleMatchType === "regex"
												? "正则，如 ^(早报|晚报)\\b"
												: "关键词，用 | 分隔，如 促销|抽奖|赞助|招聘"
										}
										value={rulePattern}
										onChange={(e) => setRulePattern(e.target.value)}
										className="h-8 flex-1 rounded-lg border border-stone-200/90 bg-stone-50/70 px-2.5 font-mono text-xs text-stone-900 outline-none focus:border-orange-400 focus:bg-white dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
									/>
									<button
										type="button"
										onClick={handleCreateRule}
										disabled={addingRule}
										className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-stone-900 px-3 text-xs font-semibold text-white transition hover:bg-stone-800 disabled:opacity-50 dark:bg-orange-500 dark:hover:bg-orange-600"
									>
										{addingRule ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
										<span>添加规则</span>
									</button>
								</div>
							</div>
						</div>

						{/* 3. Low-Score Time Decay */}
						<div className="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
									<Clock className="h-3.5 w-3.5 text-orange-500" />
									<span>低分文章时间衰减自动已读</span>
								</div>
								<button
									type="button"
									onClick={handleRunDecayNow}
									disabled={runningDecay}
									className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 hover:border-orange-300 hover:text-orange-600 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
								>
									{runningDecay && <Loader2 className="h-3 w-3 animate-spin" />}
									<span>立即清理一次</span>
								</button>
							</div>

							<label className="flex cursor-pointer items-start gap-2.5 text-xs text-stone-700 dark:text-stone-300">
								<input
									type="checkbox"
									checked={form.auto_decay_enabled === "true"}
									onChange={(e) =>
										setForm({ ...form, auto_decay_enabled: e.target.checked ? "true" : "false" })
									}
									className="mt-0.5 accent-orange-500"
								/>
								<span>
									启用自动过期归档（绝不触碰 4~5★ 高分、星标收藏、必看规则命中及核心源未评分文章）
								</span>
							</label>

							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div>
									<label className={labelClass}>超时时长（小时）</label>
									<select
										value={form.auto_decay_hours}
										onChange={(e) => setForm({ ...form, auto_decay_hours: e.target.value })}
										className={inputClass}
									>
										<option value="24">24 小时（1 天）</option>
										<option value="48">48 小时（2 天）</option>
										<option value="72">72 小时（3 天，推荐）</option>
										<option value="168">168 小时（7 天）</option>
										<option value="336">336 小时（14 天）</option>
									</select>
								</div>
								<div>
									<label className={labelClass}>自动已读最高评分</label>
									<select
										value={form.auto_decay_max_score}
										onChange={(e) => setForm({ ...form, auto_decay_max_score: e.target.value })}
										className={inputClass}
									>
										<option value="2">仅 1~2★ 低质文章</option>
										<option value="3">3★ 及以下（推荐，保留 4~5★）</option>
									</select>
								</div>
							</div>
						</div>
					</div>
				)}

				{activeTab === "ai" && (
					<div className="space-y-4">
						<div className="flex items-center justify-between gap-2">
							<h4 className="text-[11px] font-semibold tracking-wider text-stone-400 uppercase dark:text-stone-500">
								AI 摘要、额度护栏与翻译配置
							</h4>
							{dailyAiUsage && (
								<span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-stone-600 dark:bg-stone-800 dark:text-stone-300">
									今日自动 AI：{dailyAiUsage.used} / {dailyAiUsage.limit > 0 ? dailyAiUsage.limit : "∞"} 次
								</span>
							)}
						</div>

						<div className={checkboxBoxClass}>
							<label className="flex cursor-pointer items-start gap-2.5">
								<input
									type="checkbox"
									checked={form.ai_enabled === "true"}
									onChange={(e) => setForm({ ...form, ai_enabled: e.target.checked ? "true" : "false" })}
									className="mt-0.5 accent-orange-500"
								/>
								<span>启用新文章自动 AI 摘要 / 标题翻译 / 推荐度评分</span>
							</label>
							<label className="flex cursor-pointer items-start gap-2.5">
								<input
									type="checkbox"
									checked={form.batch_title_translate === "true"}
									onChange={(e) =>
										setForm({ ...form, batch_title_translate: e.target.checked ? "true" : "false" })
									}
									className="mt-0.5 accent-orange-500"
								/>
								<span>
									短讯 / 快讯源启用批量标题翻译
									<span className="mt-0.5 block text-[11px] text-stone-500 dark:text-stone-400">
										将快讯源或因字数不足跳过摘要的外文标题合并为 1 次 AI 调用批量翻成中文（成本约为逐篇摘要的 1/15）
									</span>
								</span>
							</label>
						</div>

						<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
							<div>
								<label className={labelClass}>自动摘要最小字数（等效词）</label>
								<input
									type="number"
									min={0}
									max={20000}
									step={50}
									value={form.ai_min_words}
									onChange={(e) => setForm({ ...form, ai_min_words: e.target.value })}
									className={inputClass}
								/>
								<p className="mt-1 text-[11px] leading-snug text-stone-400 dark:text-stone-500">
									汉字按字、英文按词计；低于阈值跳过自动摘要（0 = 不限），阅读时仍可手动触发
								</p>
							</div>
							<div>
								<label className={labelClass}>每日自动 AI 上限（次 / UTC 日）</label>
								<input
									type="number"
									min={0}
									max={10000}
									step={10}
									value={form.ai_daily_limit}
									onChange={(e) => setForm({ ...form, ai_daily_limit: e.target.value })}
									className={inputClass}
								/>
								<p className="mt-1 text-[11px] leading-snug text-stone-400 dark:text-stone-500">
									达上限后暂停后台自动摘要，保留免费 Neurons 给手动翻译与简报（0 = 不限）
								</p>
							</div>
						</div>

						<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
							<div>
								<label className={labelClass}>AI 引擎</label>
								<select
									value={form.ai_provider}
									onChange={(e) => setForm({ ...form, ai_provider: e.target.value as AppSettings["ai_provider"] })}
									className={inputClass}
								>
									<option value="workers-ai">Workers AI（免费额度优先）</option>
									<option value="openai-compatible">外部 OpenAI 兼容 / AI Gateway</option>
								</select>
							</div>
							<div>
								<label className={labelClass}>目标语言</label>
								<select
									value={form.target_language}
									onChange={(e) => setForm({ ...form, target_language: e.target.value })}
									className={inputClass}
								>
									<option value="zh-CN">简体中文 (zh-CN)</option>
									<option value="zh-TW">繁體中文 (zh-TW)</option>
									<option value="en">English (en)</option>
								</select>
							</div>
						</div>

						{form.ai_provider === "workers-ai" ? (
							<div>
								<label className={labelClass}>Workers AI 模型</label>
								<input
									type="text"
									value={form.ai_model}
									onChange={(e) => setForm({ ...form, ai_model: e.target.value })}
									className={`${inputClass} font-mono text-[13px]`}
								/>
								<p className="mt-1.5 text-[11px] leading-relaxed text-stone-400 dark:text-stone-500">
									性价比首选：<code>@cf/zai-org/glm-4.7-flash</code>（$0.06/M 输入，Free 套餐可用）；进阶可选{" "}
									<code>@cf/deepseek-ai/deepseek-v4.1-flash-1017</code>（需 Paid）或 <code>@cf/qwen/qwen3.8-27b</code>
								</p>
							</div>
						) : (
							<div className="space-y-3.5">
								<div>
									<label className={labelClass}>OpenAI 兼容 Base URL（推荐填 AI Gateway 地址）</label>
									<input
										type="url"
										placeholder="https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/deepseek"
										value={form.external_ai_base_url}
										onChange={(e) => setForm({ ...form, external_ai_base_url: e.target.value })}
										className={`${inputClass} font-mono text-[13px]`}
									/>
								</div>
								<div>
									<label className={labelClass}>模型 ID</label>
									<input
										type="text"
										placeholder="deepseek-chat / gemini-2.5-flash"
										value={form.external_ai_model}
										onChange={(e) => setForm({ ...form, external_ai_model: e.target.value })}
										className={`${inputClass} font-mono text-[13px]`}
									/>
								</div>
								{!capabilities.hasExternalAiKey && (
									<p className="text-[11px] leading-relaxed text-amber-600 dark:text-amber-400">
										提示：尚未检测到 <code>EXTERNAL_AI_API_KEY</code> Secret，请通过{" "}
										<code>pnpm wrangler secret put EXTERNAL_AI_API_KEY</code> 配置。
									</p>
								)}
							</div>
						)}

						<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
							<div>
								<label className={labelClass}>每日简报最低评分</label>
								<select
									value={form.digest_min_score}
									onChange={(e) => setForm({ ...form, digest_min_score: e.target.value })}
									className={inputClass}
								>
									<option value="3">3★ 及以上</option>
									<option value="4">4★ 及以上（推荐）</option>
									<option value="5">仅 5★ 必读</option>
								</select>
							</div>
							<div>
								<label className={labelClass}>新订阅默认全文模式</label>
								<select
									value={form.default_fulltext_mode}
									onChange={(e) => setForm({ ...form, default_fulltext_mode: e.target.value as FulltextMode })}
									className={inputClass}
								>
									<option value="auto">智能判断</option>
									<option value="always">总是抓全文</option>
									<option value="browser">Browser Run</option>
									<option value="off">关闭</option>
								</select>
							</div>
						</div>

						{/* Runtime Capabilities */}
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-stone-50/80 px-3.5 py-2.5 text-[11px] text-stone-500 dark:bg-stone-800/50 dark:text-stone-400">
							<span>Browser Run: {capabilities.hasBrowserBinding ? "✅ 已绑定" : "⚠️ 未绑定"}</span>
							<span className="text-stone-300 dark:text-stone-700">·</span>
							<span>图片代理签名: {capabilities.hasImageProxySecret ? "✅ 已启用" : "⚠️ 未设 Secret"}</span>
							<span className="text-stone-300 dark:text-stone-700">·</span>
							<span>AI Gateway: {capabilities.hasAiGateway ? "✅ 已配置" : "直连模式"}</span>
						</div>
					</div>
				)}

				{activeTab === "newsletter" && (
					<div className="rounded-xl border border-amber-200/80 bg-amber-50/60 p-4 dark:border-amber-500/25 dark:bg-amber-950/20">
						<div className="mb-2 flex items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300">
							<Mail className="h-4 w-4 shrink-0" />
							<span>Newsletter 邮件转 RSS（Cloudflare Email Routing）</span>
						</div>
						<p className="text-xs leading-relaxed text-amber-900/80 dark:text-amber-200/80">
							在 Cloudflare Dashboard 开启域名的 <strong>Email Routing</strong>，将收件地址（或 Catch-all）路由到本 Worker（
							<code>cf-rss</code>），发往该邮箱的所有 Newsletter 将自动剥离追踪像素并生成 AI 摘要。
						</p>
						<div className="mt-3 flex items-center gap-2">
							<input
								type="text"
								value={form.newsletter_address}
								onChange={(e) => setForm({ ...form, newsletter_address: e.target.value })}
								className="h-9 flex-1 rounded-lg border border-amber-300/80 bg-white px-3 font-mono text-xs text-stone-800 outline-none transition focus:border-amber-500 focus:ring-2 focus:ring-amber-500/15 dark:border-amber-500/30 dark:bg-stone-900 dark:text-stone-100"
							/>
							<button
								type="button"
								onClick={copyAddress}
								className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-amber-300/80 bg-white px-3 text-xs font-medium text-amber-800 transition hover:bg-amber-100/80 dark:border-amber-500/30 dark:bg-stone-900 dark:text-amber-200 dark:hover:bg-amber-950/50"
							>
								{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
								<span>{copied ? "已复制" : "复制"}</span>
							</button>
						</div>
						<button
							type="button"
							onClick={handleSimulateNewsletter}
							disabled={simulating}
							className="mt-3 flex h-8 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
						>
							{simulating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
							<span>发送一封测试 Newsletter（本地联调）</span>
						</button>
					</div>
				)}

				<div className="flex items-center justify-end gap-2.5 border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<button type="button" onClick={onClose} className={secondaryBtnClass}>
						取消
					</button>
					<button type="submit" disabled={saving} className={primaryBtnClass}>
						{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>保存设置</span>
					</button>
				</div>
			</form>
		</ModalShell>
	);
}
