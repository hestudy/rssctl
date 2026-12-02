import { BookOpen, Check, Copy, Download, Loader2, Mail, RotateCcw, Send, Trash2, Upload, X, Zap } from "lucide-react";
import { useState } from "react";
import type { AppSettings, DailyAiUsage, Feed, Folder, FulltextMode } from "../../shared/types";
import { api, type Capabilities, formatRelativeTime } from "../lib/api";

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

function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
	return (
		<div
			className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-xs sm:items-center sm:p-4"
			onClick={onClose}
		>
			<div
				className="safe-bottom max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-stone-200/80 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6 dark:border-stone-800 dark:bg-stone-900"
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
	const isAllFastNews = feeds.length > 0 && aiCount === 0 && fulltextCount === 0;
	const defaultInterval =
		feeds.length > 0 && feeds.every((f) => f.fetch_interval_min === feeds[0].fetch_interval_min)
			? feeds[0].fetch_interval_min
			: isAllFastNews
				? 10
				: 30;

	const [fulltextMode, setFulltextMode] = useState<FulltextMode>(isAllFastNews ? "off" : "auto");
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(defaultInterval);
	const [aiEnabled, setAiEnabled] = useState(!isAllFastNews);
	const [autoTranslate, setAutoTranslate] = useState(false);
	const [saving, setSaving] = useState(false);

	const applyPolicy = async (
		payload: {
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
				fulltext_mode: fulltextMode,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				fetch_interval_min: fetchIntervalMin,
			},
			"自定义策略",
		);
	};

	return (
		<ModalShell title={`分组批量策略 · ${folder.name}`} onClose={onClose}>
			<div className="space-y-4">
				<div className="rounded-xl border border-stone-200/70 bg-stone-50/80 px-3.5 py-2.5 text-xs text-stone-600 dark:border-stone-800 dark:bg-stone-800/50 dark:text-stone-400">
					当前共 <strong className="text-stone-900 dark:text-stone-100">{feeds.length}</strong> 个订阅源 ·{" "}
					{aiCount} 个开启自动摘要 · {fulltextCount} 个开启自动全文
				</div>

				{/* One-click Presets */}
				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
					<button
						type="button"
						disabled={saving || feeds.length === 0}
						onClick={() =>
							applyPolicy(
								{ fulltext_mode: "off", ai_summary_enabled: false, auto_translate: false, fetch_interval_min: 10 },
								"快讯模式（10 分钟高频 + 省额度）",
							)
						}
						className="flex flex-col items-start gap-1 rounded-xl border border-amber-200/90 bg-amber-50/60 p-3.5 text-left transition hover:border-amber-400 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-950/20 dark:hover:border-amber-400/60"
					>
						<span className="flex items-center gap-1.5 text-xs font-bold text-amber-800 dark:text-amber-300">
							<Zap className="h-3.5 w-3.5" />
							<span>一键快讯模式（高频 + 省额度）</span>
						</span>
						<span className="text-[11px] leading-relaxed text-amber-900/75 dark:text-amber-200/75">
							每 10 分钟高频拉取，关闭自动全文与单篇摘要（跳过 Workflow），外文标题自动批量翻译。
						</span>
					</button>

					<button
						type="button"
						disabled={saving || feeds.length === 0}
						onClick={() =>
							applyPolicy(
								{ fulltext_mode: "auto", ai_summary_enabled: true, auto_translate: false, fetch_interval_min: 30 },
								"深度阅读模式",
							)
						}
						className="flex flex-col items-start gap-1 rounded-xl border border-stone-200/90 bg-stone-50/80 p-3.5 text-left transition hover:border-orange-400 hover:bg-orange-50/40 disabled:opacity-50 dark:border-stone-700/80 dark:bg-stone-800/60 dark:hover:border-orange-500/60"
					>
						<span className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
							<BookOpen className="h-3.5 w-3.5 text-orange-500" />
							<span>一键深度阅读模式</span>
						</span>
						<span className="text-[11px] leading-relaxed text-stone-500 dark:text-stone-400">
							每 30 分钟基准频率（空闲自动退避至 6 小时），开启智能全文抓取与自动 AI 摘要。
						</span>
					</button>
				</div>

				{/* Custom Fine-tuning */}
				<form onSubmit={handleSubmit} className="space-y-4 border-t border-stone-100 pt-4 dark:border-stone-800/80">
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

export function SettingsModal({
	settings,
	dailyAiUsage,
	capabilities,
	onClose,
	onSaved,
	onNewsletterSimulated,
	onNotify,
}: {
	settings: AppSettings;
	dailyAiUsage?: DailyAiUsage;
	capabilities: Capabilities;
	onClose: () => void;
	onSaved: () => void;
	onNewsletterSimulated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}) {
	const [form, setForm] = useState<AppSettings>(settings);
	const [saving, setSaving] = useState(false);
	const [simulating, setSimulating] = useState(false);
	const [copied, setCopied] = useState(false);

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

	return (
		<ModalShell title="设置 · AI 模型与 Newsletter 邮件接入" onClose={onClose}>
			<form onSubmit={handleSave} className="space-y-5">
				{/* Newsletter Setup Card */}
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

				{/* AI Settings */}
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
				</div>

				{/* Runtime Capabilities */}
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-stone-50/80 px-3.5 py-2.5 text-[11px] text-stone-500 dark:bg-stone-800/50 dark:text-stone-400">
					<span>Browser Run: {capabilities.hasBrowserBinding ? "✅ 已绑定" : "⚠️ 未绑定"}</span>
					<span className="text-stone-300 dark:text-stone-700">·</span>
					<span>图片代理签名: {capabilities.hasImageProxySecret ? "✅ 已启用" : "⚠️ 未设 Secret"}</span>
					<span className="text-stone-300 dark:text-stone-700">·</span>
					<span>AI Gateway: {capabilities.hasAiGateway ? "✅ 已配置" : "直连模式"}</span>
				</div>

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
