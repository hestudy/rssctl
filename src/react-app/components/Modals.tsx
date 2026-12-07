import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	BookOpen,
	Check,
	Clock,
	Copy,
	Download,
	Filter,
	FolderPlus,
	Layers,
	Loader2,
	Mail,
	Plus,
	RotateCcw,
	Send,
	Sparkles,
	Trash2,
	Type,
	Upload,
	X,
	Zap,
} from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	AppSettings,
	DailyAiUsage,
	DedupBackfillResult,
	DedupMode,
	DedupSensitivity,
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
	ReaderDarkImageMode,
	ReaderDefaultTranslateMode,
	ReaderFontFamily,
	ReaderFontSize,
	ReaderLineHeight,
	ReaderListDensity,
	ReaderPaperTheme,
	ReaderPreferences,
	ReaderWidth,
	SettingsUpdate,
	SourceRole,
	SummaryStyle,
} from "../../shared/types";
import { api, type Capabilities, formatRelativeTime } from "../lib/api";
import { prefersReducedMotion, usePresence } from "../lib/motion";
import { ConfirmDialog, SegmentedControl } from "./ui";

const MODAL_EXIT_MS = 160;

const FOCUSABLE_SELECTOR =
	'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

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

const DEDUP_MODE_OPTIONS: ReadonlyArray<{ value: DedupMode; label: string }> = [
	{ value: "inherit", label: "跟随全局设置（默认）" },
	{ value: "enabled", label: "强制开启跨源去重" },
	{ value: "disabled", label: "豁免去重（保留全部条目）" },
];

const SOURCE_ROLE_OPTIONS: ReadonlyArray<{ value: SourceRole; label: string }> = [
	{ value: "auto", label: "自动识别（推荐）" },
	{ value: "original", label: "原创源（优先作为主文章）" },
	{ value: "aggregator", label: "聚合 / 转载源（优先被折叠）" },
];

const DEDUP_SENSITIVITY_OPTIONS: ReadonlyArray<{ value: DedupSensitivity; label: string; title: string }> = [
	{ value: "strict", label: "严格", title: "仅合并同规范链接 / 同正文指纹 / 完全同标题，几乎零误伤" },
	{ value: "balanced", label: "均衡", title: "推荐：精确匹配 + 标题相似度 / SimHash + 同语言语义聚合" },
	{ value: "aggressive", label: "强力", title: "开启跨语言语义聚合（如英文原文与中文编译合并）" },
];

const DEDUP_SENSITIVITY_HINTS: Record<DedupSensitivity, string> = {
	strict: "仅合并同链接、同正文指纹与完全一致的规范标题，最保守、几乎零误合并。",
	balanced: "推荐：叠加标题 n-gram、SimHash 文本指纹与同语言语义匹配，覆盖大多数转载与改写。",
	aggressive: "在均衡基础上开启跨语言语义聚合（如英文原文与中文转述报道），去重最彻底。",
};

const DEDUP_WINDOW_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "48", label: "48 小时（2 天）" },
	{ value: "72", label: "72 小时（3 天，推荐）" },
	{ value: "168", label: "168 小时（7 天）" },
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

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
		if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") return false;
		return el.getClientRects().length > 0;
	});
}

/**
 * Allows conditionally-mounted modals (without an external `open` prop)
 * to play their full exit animation before notifying parent to unmount.
 */
function useSelfAnimatedModal(onClose: () => void) {
	const [open, setOpen] = useState(true);
	const closingRef = useRef(false);
	const timerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (timerRef.current !== null) {
				window.clearTimeout(timerRef.current);
			}
		};
	}, []);

	const closeAnimated = useCallback(() => {
		if (closingRef.current) return;
		closingRef.current = true;
		setOpen(false);

		if (prefersReducedMotion()) {
			onClose();
			return;
		}

		timerRef.current = window.setTimeout(() => {
			onClose();
		}, MODAL_EXIT_MS);
	}, [onClose]);

	return { open, closeAnimated };
}

const ModalCloseContext = createContext<(() => void) | null>(null);

const labelClass = "mb-1.5 block text-xs font-medium text-stone-600 dark:text-stone-300";
const inputClass =
	"h-10 w-full rounded-xl border border-stone-200/90 bg-stone-50/80 px-3.5 text-sm text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:bg-white focus:ring-2 focus:ring-orange-500/15 disabled:opacity-60 dark:border-stone-700/80 dark:bg-stone-800/80 dark:text-stone-100 dark:placeholder:text-stone-500 dark:focus:border-orange-500 dark:focus:bg-stone-900 dark:focus:ring-orange-500/20";
const checkboxBoxClass =
	"space-y-2.5 rounded-xl border border-stone-200/70 bg-stone-50/70 p-3.5 text-[13px] leading-snug text-stone-700 dark:border-stone-800/80 dark:bg-stone-800/50 dark:text-stone-300";
const primaryBtnClass =
	"flex h-9 items-center justify-center gap-1.5 rounded-xl bg-orange-500 px-4 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50";
const secondaryBtnClass =
	"flex h-9 items-center justify-center rounded-xl px-4 text-xs font-semibold text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100";

function ModalCancelButton({
	children = "取消",
	disabled = false,
}: {
	children?: React.ReactNode;
	disabled?: boolean;
}) {
	const requestClose = useContext(ModalCloseContext);
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={() => requestClose?.()}
			className={secondaryBtnClass}
		>
			{children}
		</button>
	);
}

function ModalShell({
	open = true,
	title,
	headerBadge,
	subheader,
	footer,
	onSubmit,
	scrollResetKey,
	onClose,
	maxWidthClass = "max-w-lg",
	dirty = false,
	busy = false,
	disableEscape = false,
	children,
}: {
	open?: boolean;
	title: string;
	headerBadge?: React.ReactNode;
	subheader?: React.ReactNode;
	footer?: React.ReactNode;
	onSubmit?: React.FormEventHandler<HTMLFormElement>;
	scrollResetKey?: string | number;
	onClose: () => void;
	maxWidthClass?: string;
	dirty?: boolean;
	busy?: boolean;
	disableEscape?: boolean;
	children: React.ReactNode;
}) {
	const titleId = useId();
	const { mounted, state } = usePresence(open, MODAL_EXIT_MS);
	const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

	const panelRef = useRef<HTMLDivElement | null>(null);
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const previousFocusRef = useRef<HTMLElement | null>(
		open && typeof document !== "undefined" && document.activeElement instanceof HTMLElement
			? document.activeElement
			: null,
	);
	const wasOpenRef = useRef(false);

	const requestClose = useCallback(() => {
		if (busy) return;
		if (dirty) {
			setConfirmDiscardOpen(true);
			return;
		}
		onClose();
	}, [busy, dirty, onClose]);

	// Reset discard confirmation if modal closes externally
	useEffect(() => {
		if (!open) {
			setConfirmDiscardOpen(false);
		}
	}, [open]);

	// Reset body scroll position when tab/section changes
	useEffect(() => {
		if (scrollResetKey === undefined) return;
		if (bodyRef.current) {
			bodyRef.current.scrollTop = 0;
		}
	}, [scrollResetKey]);

	// Capture trigger focus on open and restore on close
	useLayoutEffect(() => {
		if (open && !wasOpenRef.current) {
			wasOpenRef.current = true;
			if (!previousFocusRef.current && typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
				previousFocusRef.current = document.activeElement;
			}
		} else if (!open && wasOpenRef.current) {
			wasOpenRef.current = false;
			const prev = previousFocusRef.current;
			previousFocusRef.current = null;
			if (prev && prev.isConnected) {
				prev.focus({ preventScroll: true });
			}
		}
	}, [open]);

	// Restore focus on unmount if closed abruptly
	useEffect(() => {
		return () => {
			const prev = previousFocusRef.current;
			previousFocusRef.current = null;
			if (prev && prev.isConnected) {
				prev.focus({ preventScroll: true });
			}
		};
	}, []);

	// Move focus inside dialog when mounted and open
	useEffect(() => {
		if (!open || !mounted) return;
		const frame = window.requestAnimationFrame(() => {
			const panel = panelRef.current;
			if (!panel) return;
			const autoFocusEl = panel.querySelector<HTMLElement>("[data-autofocus]:not([disabled])");
			if (autoFocusEl) {
				autoFocusEl.focus({ preventScroll: true });
				return;
			}
			if (panel.contains(document.activeElement)) return;
			const focusables = getFocusableElements(panel);
			if (focusables.length > 0) {
				focusables[0].focus({ preventScroll: true });
			} else {
				panel.focus({ preventScroll: true });
			}
		});
		return () => window.cancelAnimationFrame(frame);
	}, [open, mounted]);

	// Escape to close & Tab focus trap (capture phase so dirty guard takes precedence over global shortcuts)
	useEffect(() => {
		if (!open || !mounted || confirmDiscardOpen || disableEscape) return;

		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.isComposing) return;

			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				requestClose();
				return;
			}

			if (e.key === "Tab") {
				const panel = panelRef.current;
				if (!panel) return;
				const focusables = getFocusableElements(panel);
				if (focusables.length === 0) {
					e.preventDefault();
					panel.focus({ preventScroll: true });
					return;
				}
				const first = focusables[0];
				const last = focusables[focusables.length - 1];
				const active = document.activeElement as HTMLElement | null;

				if (e.shiftKey) {
					if (!active || active === first || !panel.contains(active)) {
						e.preventDefault();
						last.focus();
					}
				} else {
					if (!active || active === last || !panel.contains(active)) {
						e.preventDefault();
						first.focus();
					}
				}
			}
		};

		window.addEventListener("keydown", handleKeyDown, true);
		return () => window.removeEventListener("keydown", handleKeyDown, true);
	}, [open, mounted, confirmDiscardOpen, disableEscape, requestClose]);

	if (!mounted && !confirmDiscardOpen) return null;

	const isExiting = state === "exiting";
	const backdropAnimClass = isExiting ? "anim-backdrop-exit" : "anim-backdrop-enter";
	const panelAnimClass = isExiting
		? "anim-sheet-exit sm:anim-modal-exit"
		: "anim-sheet-enter sm:anim-modal-enter";

	const bodyContent = (
		<>
			<div
				ref={bodyRef}
				className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6 ${
					footer ? "" : "pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-6"
				}`}
			>
				{children}
			</div>
			{footer && (
				<div className="shrink-0 border-t border-stone-100 bg-stone-50/70 px-5 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom,0px))] sm:px-6 sm:py-4 dark:border-stone-800/80 dark:bg-stone-900/95">
					{footer}
				</div>
			)}
		</>
	);

	return (
		<>
			{mounted && (
				<div
					className={`fixed inset-0 z-50 flex items-end justify-center bg-black/50 pt-6 backdrop-blur-xs sm:items-center sm:p-6 ${backdropAnimClass}`}
					onClick={requestClose}
				>
					<div
						ref={panelRef}
						role="dialog"
						aria-modal="true"
						aria-labelledby={titleId}
						tabIndex={-1}
						className={`flex max-h-[90dvh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-t-2xl border border-stone-200/80 bg-white shadow-2xl outline-none sm:max-h-[85dvh] sm:rounded-2xl dark:border-stone-800 dark:bg-stone-900 ${panelAnimClass}`}
						onClick={(e) => e.stopPropagation()}
					>
						<ModalCloseContext.Provider value={requestClose}>
							<div className="flex shrink-0 items-center justify-between gap-3 border-b border-stone-100 px-5 py-4 sm:px-6 dark:border-stone-800/80">
								<div className="flex min-w-0 flex-wrap items-center gap-2">
									<h3 id={titleId} className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
										{title}
									</h3>
									{headerBadge}
								</div>
								<button
									type="button"
									onClick={requestClose}
									disabled={busy}
									aria-label="关闭弹窗"
									className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-stone-700 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 dark:hover:bg-stone-800 dark:hover:text-stone-200"
								>
									<X className="h-4 w-4" />
								</button>
							</div>
							{subheader && (
								<div className="shrink-0 border-b border-stone-100 bg-stone-50/50 px-5 py-3 sm:px-6 dark:border-stone-800/80 dark:bg-stone-900/70">
									{subheader}
								</div>
							)}
							{onSubmit ? (
								<form onSubmit={onSubmit} className="flex min-h-0 flex-1 flex-col">
									{bodyContent}
								</form>
							) : (
								<div className="flex min-h-0 flex-1 flex-col">{bodyContent}</div>
							)}
						</ModalCloseContext.Provider>
					</div>
				</div>
			)}

			<ConfirmDialog
				open={confirmDiscardOpen}
				title="放弃未保存的修改？"
				description="当前表单包含尚未保存的变更，关闭后这些修改将会丢失。"
				confirmLabel="放弃修改"
				cancelLabel="继续编辑"
				destructive
				onConfirm={() => {
					setConfirmDiscardOpen(false);
					onClose();
				}}
				onCancel={() => setConfirmDiscardOpen(false)}
			/>
		</>
	);
}

export function CreateFolderModal({
	open,
	onClose,
	onCreated,
}: {
	open: boolean;
	onClose: () => void;
	onCreated: (name: string) => Promise<void> | void;
}) {
	const [name, setName] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		if (open) {
			setName("");
			setError(null);
			setSubmitting(false);
		}
	}, [open]);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmed = name.trim();
		if (!trimmed) {
			setError("请输入文件夹名称");
			inputRef.current?.focus();
			return;
		}

		setError(null);
		setSubmitting(true);
		try {
			await onCreated(trimmed);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "创建文件夹失败，请重试");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<ModalShell
			open={open}
			title="新建文件夹"
			onClose={onClose}
			onSubmit={handleSubmit}
			busy={submitting}
			maxWidthClass="max-w-sm"
			footer={
				<div className="flex items-center justify-end gap-2.5">
					<ModalCancelButton disabled={submitting}>取消</ModalCancelButton>
					<button type="submit" disabled={submitting} className={primaryBtnClass}>
						{submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderPlus className="h-3.5 w-3.5" />}
						<span>创建文件夹</span>
					</button>
				</div>
			}
		>
			<div className="space-y-4">
				<div>
					<label htmlFor="create-folder-name" className={labelClass}>
						文件夹名称 *
					</label>
					<input
						ref={inputRef}
						id="create-folder-name"
						type="text"
						data-autofocus
						maxLength={40}
						disabled={submitting}
						placeholder="例如：技术深度、AI 前沿、每日快讯"
						value={name}
						onChange={(e) => {
							setName(e.target.value);
							if (error) setError(null);
						}}
						className={inputClass}
					/>
					<p className="mt-1.5 text-[11px] text-stone-400 dark:text-stone-500">
						可按主题或阅读优先级整理订阅源，后续支持一键配置分组批量策略。
					</p>
				</div>

				{error && (
					<div
						role="alert"
						className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300"
					>
						<AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{error}</span>
					</div>
				)}
			</div>
		</ModalShell>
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
	const { open, closeAnimated } = useSelfAnimatedModal(onClose);
	const [feedUrl, setFeedUrl] = useState("");
	const [title, setTitle] = useState("");
	const [folderId, setFolderId] = useState<string>("");
	const [tier, setTier] = useState<FeedTier>("normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>("auto");
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(30);
	const [aiEnabled, setAiEnabled] = useState(true);
	const [autoTranslate, setAutoTranslate] = useState(false);
	const [submitting, setSubmitting] = useState(false);

	const isDirty = Boolean(feedUrl.trim() || title.trim());

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!feedUrl.trim()) {
			onNotify("请填写 Feed URL", "error");
			return;
		}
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
			closeAnimated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "添加订阅失败", "error");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<ModalShell
			open={open}
			title="添加 RSS / Atom / JSON Feed"
			onClose={closeAnimated}
			onSubmit={handleSubmit}
			dirty={isDirty}
			busy={submitting}
			footer={
				<div className="flex items-center justify-end gap-2.5">
					<ModalCancelButton disabled={submitting}>取消</ModalCancelButton>
					<button type="submit" disabled={submitting} className={primaryBtnClass}>
						{submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>订阅并拉取</span>
					</button>
				</div>
			}
		>
			<div className="space-y-4">
				<div>
					<label className={labelClass}>Feed URL *</label>
					<input
						type="url"
						required
						data-autofocus
						disabled={submitting}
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
							disabled={submitting}
							placeholder="留空自动识别"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							className={inputClass}
						/>
					</div>
					<div>
						<label className={labelClass}>分组</label>
						<select
							value={folderId}
							disabled={submitting}
							onChange={(e) => setFolderId(e.target.value)}
							className={inputClass}
						>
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
					<select
						value={tier}
						disabled={submitting}
						onChange={(e) => setTier(e.target.value as FeedTier)}
						className={inputClass}
					>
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
							disabled={submitting}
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
							disabled={submitting}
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
							disabled={submitting}
							onChange={(e) => setAiEnabled(e.target.checked)}
							className="mt-0.5 accent-orange-500"
						/>
						<span>新文章入库自动生成 AI 摘要、中文标题与推荐度评分</span>
					</label>
					<label className="flex cursor-pointer items-start gap-2.5">
						<input
							type="checkbox"
							checked={autoTranslate}
							disabled={submitting}
							onChange={(e) => setAutoTranslate(e.target.checked)}
							className="mt-0.5 accent-orange-500"
						/>
						<span>自动翻译全文（建议仅对高价值英文精读源开启，以节省免费 AI 额度）</span>
					</label>
				</div>
			</div>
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
	const { open, closeAnimated } = useSelfAnimatedModal(onClose);
	const [title, setTitle] = useState(feed.title);
	const [folderId, setFolderId] = useState(feed.folder_id || "");
	const [tier, setTier] = useState<FeedTier>(feed.tier || "normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>(feed.fulltext_mode);
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(feed.fetch_interval_min || 30);
	const [dedupMode, setDedupMode] = useState<DedupMode>(feed.dedup_mode || "inherit");
	const [sourceRole, setSourceRole] = useState<SourceRole>(feed.source_role || "auto");
	const [aiEnabled, setAiEnabled] = useState(feed.ai_summary_enabled === 1);
	const [autoTranslate, setAutoTranslate] = useState(feed.auto_translate === 1);
	const [isPaused, setIsPaused] = useState(feed.is_paused === 1);
	const [saving, setSaving] = useState(false);
	const [resyncing, setResyncing] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [confirmAction, setConfirmAction] = useState<"resync" | "delete" | null>(null);

	const isBusy = saving || resyncing || deleting;
	const isDirty =
		title !== feed.title ||
		folderId !== (feed.folder_id || "") ||
		tier !== (feed.tier || "normal") ||
		fulltextMode !== feed.fulltext_mode ||
		(feed.type === "rss" && fetchIntervalMin !== (feed.fetch_interval_min || 30)) ||
		dedupMode !== (feed.dedup_mode || "inherit") ||
		sourceRole !== (feed.source_role || "auto") ||
		aiEnabled !== (feed.ai_summary_enabled === 1) ||
		autoTranslate !== (feed.auto_translate === 1) ||
		isPaused !== (feed.is_paused === 1);

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmedTitle = title.trim();
		if (!trimmedTitle) {
			onNotify("请填写订阅源名称", "error");
			return;
		}
		setSaving(true);
		try {
			await api.updateFeed(feed.id, {
				title: trimmedTitle,
				folder_id: folderId || null,
				tier,
				fulltext_mode: fulltextMode,
				...(feed.type === "rss" ? { fetch_interval_min: fetchIntervalMin } : {}),
				dedup_mode: dedupMode,
				source_role: sourceRole,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				is_paused: isPaused,
			});
			onNotify("订阅源设置已保存");
			onUpdated();
			closeAnimated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "保存失败", "error");
		} finally {
			setSaving(false);
		}
	};

	const executeResyncRss = async () => {
		setResyncing(true);
		try {
			await api.updateFeed(feed.id, {
				title: title.trim() || feed.title,
				folder_id: folderId || null,
				tier,
				fulltext_mode: fulltextMode,
				fetch_interval_min: fetchIntervalMin,
				dedup_mode: dedupMode,
				source_role: sourceRole,
				ai_summary_enabled: aiEnabled,
				auto_translate: autoTranslate,
				is_paused: isPaused,
			});
			const { result } = await api.refreshFeed(feed.id, {
				force: true,
				overwriteExisting: true,
				skipFulltext: true,
			});
			setConfirmAction(null);
			if (result.status === "error") {
				onNotify(`重拉 RSS 失败：${result.error}`, "error");
			} else {
				const updated = result.updatedCount ?? 0;
				onNotify(`已恢复更新 ${updated} 篇、新增 ${result.insertedCount} 篇文章（已同步保存设置）`);
				onUpdated();
				closeAnimated();
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "重拉 RSS 失败", "error");
		} finally {
			setResyncing(false);
		}
	};

	const executeDelete = async () => {
		setDeleting(true);
		try {
			await api.deleteFeed(feed.id);
			setConfirmAction(null);
			onNotify("已取消订阅");
			onUpdated();
			closeAnimated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "取消订阅失败", "error");
		} finally {
			setDeleting(false);
		}
	};

	return (
		<>
			<ModalShell
				open={open}
				title={`编辑订阅源 · ${feed.type === "newsletter" ? "Newsletter" : "RSS"}`}
				headerBadge={
					isDirty ? (
						<span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/80 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-300">
							<span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
							未保存变更
						</span>
					) : null
				}
				onClose={closeAnimated}
				onSubmit={handleSave}
				dirty={isDirty}
				busy={isBusy}
				disableEscape={confirmAction !== null}
				footer={
					<div className="flex items-center justify-between gap-2.5">
						<button
							type="button"
							disabled={isBusy}
							onClick={() => setConfirmAction("delete")}
							className="flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-red-600 transition hover:bg-red-50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/40"
						>
							{deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
							<span>取消订阅</span>
						</button>
						<div className="flex items-center gap-2.5">
							<ModalCancelButton disabled={isBusy}>取消</ModalCancelButton>
							<button type="submit" disabled={isBusy} className={primaryBtnClass}>
								{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
								<span>保存</span>
							</button>
						</div>
					</div>
				}
			>
				<div className="space-y-4">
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
							<input
								type="text"
								disabled={isBusy}
								value={title}
								onChange={(e) => setTitle(e.target.value)}
								className={inputClass}
							/>
						</div>
						<div>
							<label className={labelClass}>分组</label>
							<select
								value={folderId}
								disabled={isBusy}
								onChange={(e) => setFolderId(e.target.value)}
								className={inputClass}
							>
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
						<select
							value={tier}
							disabled={isBusy}
							onChange={(e) => setTier(e.target.value as FeedTier)}
							className={inputClass}
						>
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
										disabled={isBusy}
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
										disabled={isBusy}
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

					<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
						<div>
							<label className={labelClass}>去重策略</label>
							<select
								value={dedupMode}
								disabled={isBusy}
								onChange={(e) => setDedupMode(e.target.value as DedupMode)}
								className={inputClass}
							>
								{DEDUP_MODE_OPTIONS.map((opt) => (
									<option key={opt.value} value={opt.value}>
										{opt.label}
									</option>
								))}
							</select>
						</div>
						<div>
							<label className={labelClass}>来源角色</label>
							<select
								value={sourceRole}
								disabled={isBusy}
								onChange={(e) => setSourceRole(e.target.value as SourceRole)}
								className={inputClass}
							>
								{SOURCE_ROLE_OPTIONS.map((opt) => (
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
								disabled={isBusy}
								onChange={(e) => setAiEnabled(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动 AI 摘要</span>
						</label>
						<label className="flex cursor-pointer items-center gap-2.5">
							<input
								type="checkbox"
								checked={autoTranslate}
								disabled={isBusy}
								onChange={(e) => setAutoTranslate(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动全文翻译</span>
						</label>
						<label className="flex cursor-pointer items-center gap-2.5">
							<input
								type="checkbox"
								checked={isPaused}
								disabled={isBusy}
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
								onClick={() => setConfirmAction("resync")}
								disabled={isBusy}
								className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-stone-200/90 bg-white px-3 text-xs font-medium text-stone-700 shadow-2xs transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:border-orange-500/50 dark:hover:text-orange-400"
							>
								{resyncing ? (
									<Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />
								) : (
									<RotateCcw className="h-3.5 w-3.5" />
								)}
								<span>重拉 RSS 原文</span>
							</button>
						</div>
					)}
				</div>
			</ModalShell>

			<ConfirmDialog
				open={confirmAction === "resync"}
				title="确认重拉 RSS 原文？"
				description="将跳过缓存重新拉取 RSS，并用 RSS 原生正文覆盖该源当前在列文章（保留已读与收藏状态），同时保存当前表单修改。"
				confirmLabel="开始重拉"
				cancelLabel="取消"
				busy={resyncing}
				onConfirm={executeResyncRss}
				onCancel={() => {
					if (!resyncing) setConfirmAction(null);
				}}
			/>

			<ConfirmDialog
				open={confirmAction === "delete"}
				title={`删除订阅源「${feed.title}」？`}
				description="删除后该订阅源及其全部历史文章将被永久移除，此操作无法撤销。"
				confirmLabel="确认删除"
				cancelLabel="取消"
				destructive
				busy={deleting}
				onConfirm={executeDelete}
				onCancel={() => {
					if (!deleting) setConfirmAction(null);
				}}
			/>
		</>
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
	const { open, closeAnimated } = useSelfAnimatedModal(onClose);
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

	const defaultDedupMode: DedupMode =
		feeds.length > 0 && feeds.every((f) => (f.dedup_mode || "inherit") === (feeds[0].dedup_mode || "inherit"))
			? feeds[0].dedup_mode || "inherit"
			: "inherit";
	const defaultSourceRole: SourceRole =
		feeds.length > 0 && feeds.every((f) => (f.source_role || "auto") === (feeds[0].source_role || "auto"))
			? feeds[0].source_role || "auto"
			: "auto";

	const [tier, setTier] = useState<FeedTier>(isAllFilter ? "filter" : "normal");
	const [fulltextMode, setFulltextMode] = useState<FulltextMode>(isAllFastNews ? "off" : "auto");
	const [fetchIntervalMin, setFetchIntervalMin] = useState<number>(defaultInterval);
	const [dedupMode, setDedupMode] = useState<DedupMode>(defaultDedupMode);
	const [sourceRole, setSourceRole] = useState<SourceRole>(defaultSourceRole);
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
			dedup_mode?: DedupMode;
			source_role?: SourceRole;
		},
		label: string,
	) => {
		setSaving(true);
		try {
			const res = await api.updateFolderPolicy(folder.id, payload);
			onNotify(`已对「${folder.name}」的 ${res.updatedFeeds} 个源应用${label}`);
			onUpdated();
			closeAnimated();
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
				dedup_mode: dedupMode,
				source_role: sourceRole,
			},
			"自定义策略",
		);
	};

	return (
		<ModalShell
			open={open}
			title={`分组批量策略 · ${folder.name}`}
			onClose={closeAnimated}
			onSubmit={handleSubmit}
			busy={saving}
			maxWidthClass="max-w-xl"
			footer={
				<div className="flex items-center justify-end gap-2.5">
					<ModalCancelButton disabled={saving}>取消</ModalCancelButton>
					<button type="submit" disabled={saving || feeds.length === 0} className={primaryBtnClass}>
						{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>批量保存</span>
					</button>
				</div>
			}
		>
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
						className="flex flex-col items-start gap-1 rounded-xl border border-emerald-200/90 bg-emerald-50/60 p-3.5 text-left transition hover:border-emerald-400 hover:bg-emerald-50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-950/20 dark:hover:border-emerald-400/60"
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
						className="flex flex-col items-start gap-1 rounded-xl border border-amber-200/90 bg-amber-50/60 p-3.5 text-left transition hover:border-amber-400 hover:bg-amber-50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-950/20 dark:hover:border-amber-400/60"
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
						className="flex flex-col items-start gap-1 rounded-xl border border-stone-200/90 bg-stone-50/80 p-3.5 text-left transition hover:border-orange-400 hover:bg-orange-50/40 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700/80 dark:bg-stone-800/60 dark:hover:border-orange-500/60"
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
				<div className="space-y-4 border-t border-stone-100 pt-4 dark:border-stone-800/80">
					<div>
						<label className={labelClass}>阅读分层（全组应用）</label>
						<select
							value={tier}
							disabled={saving}
							onChange={(e) => setTier(e.target.value as FeedTier)}
							className={inputClass}
						>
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
								disabled={saving}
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
								disabled={saving}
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

					<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
						<div>
							<label className={labelClass}>去重策略（全组应用）</label>
							<select
								value={dedupMode}
								disabled={saving}
								onChange={(e) => setDedupMode(e.target.value as DedupMode)}
								className={inputClass}
							>
								{DEDUP_MODE_OPTIONS.map((opt) => (
									<option key={opt.value} value={opt.value}>
										{opt.label}
									</option>
								))}
							</select>
						</div>
						<div>
							<label className={labelClass}>来源角色（全组应用）</label>
							<select
								value={sourceRole}
								disabled={saving}
								onChange={(e) => setSourceRole(e.target.value as SourceRole)}
								className={inputClass}
							>
								{SOURCE_ROLE_OPTIONS.map((opt) => (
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
								disabled={saving}
								onChange={(e) => setAiEnabled(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动 AI 摘要</span>
						</label>
						<label className="flex cursor-pointer items-center gap-2.5">
							<input
								type="checkbox"
								checked={autoTranslate}
								disabled={saving}
								onChange={(e) => setAutoTranslate(e.target.checked)}
								className="accent-orange-500"
							/>
							<span>开启入库自动全文翻译</span>
						</label>
					</div>
				</div>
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
	const { open, closeAnimated } = useSelfAnimatedModal(onClose);
	const [xmlText, setXmlText] = useState("");
	const [importing, setImporting] = useState(false);

	const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;
		try {
			const content = await file.text();
			setXmlText(content);
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "读取 OPML 文件失败", "error");
		} finally {
			e.target.value = "";
		}
	};

	const handleImport = async () => {
		if (!xmlText.trim()) return;
		setImporting(true);
		try {
			const res = await api.importOpml(xmlText);
			onNotify(`导入完成：新增 ${res.imported} 个订阅源，跳过 ${res.skipped} 个，后台已开始拉取`);
			onImported();
			closeAnimated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "OPML 导入失败", "error");
		} finally {
			setImporting(false);
		}
	};

	return (
		<ModalShell
			open={open}
			title="OPML 导入与导出"
			onClose={closeAnimated}
			dirty={Boolean(xmlText.trim())}
			busy={importing}
			footer={
				<div className="flex items-center justify-end gap-2.5">
					<ModalCancelButton disabled={importing}>关闭</ModalCancelButton>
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
			}
		>
			<div className="space-y-5">
				<div className="flex items-center justify-between gap-4 rounded-xl border border-stone-200/80 bg-stone-50/80 p-4 dark:border-stone-800 dark:bg-stone-800/50">
					<div className="min-w-0">
						<p className="text-[13px] font-semibold text-stone-800 dark:text-stone-100">导出当前订阅</p>
						<p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">下载标准 OPML 2.0 文件作为备份</p>
					</div>
					<a
						href="/api/opml/export"
						download="cf-rss-subscriptions.opml"
						className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 text-xs font-semibold text-stone-700 shadow-2xs transition hover:bg-stone-100 active:scale-[0.97] dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
					>
						<Download className="h-3.5 w-3.5" />
						<span>导出 OPML</span>
					</a>
				</div>

				<div>
					<div className="mb-1.5 flex items-center justify-between">
						<span className="text-xs font-medium text-stone-600 dark:text-stone-300">导入 OPML 文件或粘贴 XML</span>
						<label className="flex cursor-pointer items-center gap-1 text-xs font-medium text-orange-600 transition hover:text-orange-700 hover:underline active:scale-[0.97] dark:text-orange-400">
							<Upload className="h-3.5 w-3.5" />
							<span>选择文件</span>
							<input
								type="file"
								accept=".opml,.xml,text/xml"
								disabled={importing}
								onChange={handleFile}
								className="hidden"
							/>
						</label>
					</div>
					<textarea
						rows={7}
						disabled={importing}
						value={xmlText}
						onChange={(e) => setXmlText(e.target.value)}
						placeholder='<opml version="2.0"><body>...</body></opml>'
						className="w-full rounded-xl border border-stone-200/90 bg-stone-50/80 p-3.5 font-mono text-xs leading-relaxed text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-orange-400 focus:bg-white focus:ring-2 focus:ring-orange-500/15 disabled:opacity-60 dark:border-stone-700/80 dark:bg-stone-800/80 dark:text-stone-100 dark:focus:border-orange-500 dark:focus:bg-stone-900 dark:focus:ring-orange-500/20"
					/>
				</div>
			</div>
		</ModalShell>
	);
}

type SettingsTab = "noise" | "ai" | "display" | "newsletter";

const SETTINGS_TABS: Array<{ value: SettingsTab; label: string }> = [
	{ value: "noise", label: "兴趣与降噪" },
	{ value: "ai", label: "AI 与翻译" },
	{ value: "display", label: "阅读显示" },
	{ value: "newsletter", label: "邮件接入" },
];

const READER_PREFS_STORAGE_KEY = "cf-rss-reader-prefs";
const LIST_DENSITY_STORAGE_KEY = "cf-rss-list-density";
const READER_PREFS_EVENT = "cf-rss-reader-prefs-changed";

const DEFAULT_READER_DISPLAY_PREFS: Required<ReaderPreferences> = {
	fontFamily: "sans",
	fontSize: "md",
	width: "normal",
	paperTheme: "auto",
	lineHeight: "normal",
	codeWrap: false,
	darkImageMode: "auto",
	defaultAiExpanded: true,
	defaultTranslateMode: "original",
	listDensity: "comfortable",
	showSidebarToc: false,
};

const VALID_PAPER_THEMES = new Set<ReaderPaperTheme>(["auto", "light", "sepia", "dark", "oled"]);
const VALID_FONT_SIZES = new Set<ReaderFontSize>(["xs", "sm", "md", "lg", "xl"]);
const VALID_LINE_HEIGHTS = new Set<ReaderLineHeight>(["compact", "normal", "relaxed"]);
const VALID_WIDTHS = new Set<ReaderWidth>(["narrow", "normal", "wide"]);
const VALID_DARK_IMAGE_MODES = new Set<ReaderDarkImageMode>(["auto", "soft", "light-bg", "invert"]);
const VALID_TRANSLATE_MODES = new Set<ReaderDefaultTranslateMode>(["original", "bilingual", "translated"]);

const PAPER_THEME_OPTIONS: ReadonlyArray<{
	value: ReaderPaperTheme;
	label: string;
	swatchClass: string;
}> = [
	{ value: "auto", label: "跟随系统", swatchClass: "bg-gradient-to-br from-white via-stone-100 to-stone-800" },
	{ value: "light", label: "纯白纸", swatchClass: "bg-white" },
	{ value: "sepia", label: "暖纸", swatchClass: "bg-[#f6f1e6]" },
	{ value: "dark", label: "暗灰", swatchClass: "bg-stone-900" },
	{ value: "oled", label: "纯黑 OLED", swatchClass: "bg-black" },
];

const FONT_FAMILY_OPTIONS: ReadonlyArray<{ value: ReaderFontFamily; label: string }> = [
	{ value: "sans", label: "无衬线（现代清晰）" },
	{ value: "serif", label: "衬线体（书刊阅读）" },
];

const FONT_SIZE_OPTIONS: ReadonlyArray<{ value: ReaderFontSize; label: string }> = [
	{ value: "xs", label: "极小" },
	{ value: "sm", label: "偏小" },
	{ value: "md", label: "标准" },
	{ value: "lg", label: "偏大" },
	{ value: "xl", label: "特大" },
];

const LINE_HEIGHT_OPTIONS: ReadonlyArray<{ value: ReaderLineHeight; label: string }> = [
	{ value: "compact", label: "紧凑" },
	{ value: "normal", label: "舒适" },
	{ value: "relaxed", label: "宽松" },
];

const READER_WIDTH_OPTIONS: ReadonlyArray<{ value: ReaderWidth; label: string; title: string }> = [
	{ value: "narrow", label: "窄栏", title: "600px，适合深度长文精读" },
	{ value: "normal", label: "标准", title: "680px，默认均衡行宽" },
	{ value: "wide", label: "宽栏", title: "820px，适合多列表格与代码" },
];

const DARK_IMAGE_MODE_OPTIONS: ReadonlyArray<{ value: ReaderDarkImageMode; label: string; title: string }> = [
	{ value: "auto", label: "自动", title: "暗色纸张默认柔和微降亮度，保护视觉舒适" },
	{ value: "soft", label: "柔和压暗", title: "进一步降低图片眩光，适合夜间阅读" },
	{ value: "light-bg", label: "浅灰底垫", title: "给透明底架构图/公式增加柔和浅灰底垫，避免黑线隐身" },
	{ value: "invert", label: "线图反色", title: "反转暗色模式下的白底黑线图与公式图" },
];

const DARK_IMAGE_MODE_HINTS: Record<ReaderDarkImageMode, string> = {
	auto: "暗色/OLED 纸张下自动微降高亮图眩光；单张图表仍可在正文点击切换底垫或反色。",
	soft: "更柔和地降低所有正文图片亮度与对比度，减少深夜阅读时的白屏刺眼感。",
	"light-bg": "为透明背景 PNG/SVG 架构图与公式提供柔和浅底垫，彻底解决“黑底黑线”看不清的问题。",
	invert: "在暗色纸张下对线稿、图表与数学公式自动反色，保留原图色相的同时融入深色页面。",
};

const LIST_DENSITY_OPTIONS: ReadonlyArray<{ value: ReaderListDensity; label: string }> = [
	{ value: "comfortable", label: "舒适（含摘要与缩略图）" },
	{ value: "compact", label: "紧凑（高密度标题速览）" },
];

const PREVIEW_FONT_SIZE: Record<ReaderFontSize, string> = {
	xs: "0.875rem",
	sm: "0.9375rem",
	md: "1.03125rem",
	lg: "1.15625rem",
	xl: "1.28125rem",
};

const PREVIEW_LINE_HEIGHT: Record<ReaderLineHeight, number> = {
	compact: 1.55,
	normal: 1.78,
	relaxed: 2,
};

function sanitizeReaderPrefs(raw: Partial<ReaderPreferences> | null | undefined): Required<ReaderPreferences> {
	const r = raw ?? {};
	return {
		fontFamily: r.fontFamily === "serif" ? "serif" : "sans",
		fontSize: r.fontSize && VALID_FONT_SIZES.has(r.fontSize) ? r.fontSize : DEFAULT_READER_DISPLAY_PREFS.fontSize,
		width: r.width && VALID_WIDTHS.has(r.width) ? r.width : DEFAULT_READER_DISPLAY_PREFS.width,
		paperTheme:
			r.paperTheme && VALID_PAPER_THEMES.has(r.paperTheme) ? r.paperTheme : DEFAULT_READER_DISPLAY_PREFS.paperTheme,
		lineHeight:
			r.lineHeight && VALID_LINE_HEIGHTS.has(r.lineHeight) ? r.lineHeight : DEFAULT_READER_DISPLAY_PREFS.lineHeight,
		codeWrap: typeof r.codeWrap === "boolean" ? r.codeWrap : DEFAULT_READER_DISPLAY_PREFS.codeWrap,
		darkImageMode:
			r.darkImageMode && VALID_DARK_IMAGE_MODES.has(r.darkImageMode)
				? r.darkImageMode
				: DEFAULT_READER_DISPLAY_PREFS.darkImageMode,
		defaultAiExpanded:
			typeof r.defaultAiExpanded === "boolean"
				? r.defaultAiExpanded
				: DEFAULT_READER_DISPLAY_PREFS.defaultAiExpanded,
		defaultTranslateMode:
			r.defaultTranslateMode && VALID_TRANSLATE_MODES.has(r.defaultTranslateMode)
				? r.defaultTranslateMode
				: DEFAULT_READER_DISPLAY_PREFS.defaultTranslateMode,
		listDensity: r.listDensity === "compact" ? "compact" : "comfortable",
		showSidebarToc:
			typeof r.showSidebarToc === "boolean" ? r.showSidebarToc : DEFAULT_READER_DISPLAY_PREFS.showSidebarToc,
	};
}

function parseReaderPrefsJson(rawJson?: string | null): Partial<ReaderPreferences> | null {
	if (!rawJson || !rawJson.trim()) return null;
	try {
		const parsed = JSON.parse(rawJson);
		if (parsed && typeof parsed === "object") {
			return parsed as Partial<ReaderPreferences>;
		}
		return null;
	} catch {
		return null;
	}
}

function readLocalReaderPrefsFallback(): Partial<ReaderPreferences> {
	if (typeof window === "undefined") return {};
	try {
		const raw = localStorage.getItem(READER_PREFS_STORAGE_KEY);
		const parsed = parseReaderPrefsJson(raw) ?? {};
		if (!parsed.listDensity) {
			const density = localStorage.getItem(LIST_DENSITY_STORAGE_KEY);
			if (density === "compact" || density === "comfortable") {
				parsed.listDensity = density;
			}
		}
		return parsed;
	} catch {
		return {};
	}
}

function resolveInitialReaderPrefs(settingJson?: string): Required<ReaderPreferences> {
	const fromServer = parseReaderPrefsJson(settingJson);
	if (fromServer) {
		return sanitizeReaderPrefs(fromServer);
	}
	return sanitizeReaderPrefs(readLocalReaderPrefsFallback());
}

const RULE_FIELD_LABELS: Record<FilterRuleField, string> = {
	title: "标题",
	content: "正文摘要",
	author: "作者",
	url: "链接",
	any: "全部字段",
};

const SUMMARY_STYLE_OPTIONS: ReadonlyArray<{ value: SummaryStyle; label: string; title: string }> = [
	{ value: "sharp", label: "犀利精炼", title: "结论先行，直击数据与核心差异，拒绝模板套话" },
	{ value: "deep", label: "深度拆解", title: "侧重原理机制、架构权衡与潜在局限" },
	{ value: "plain", label: "通俗直白", title: "去术语化表达，适合快速跨领域理解" },
];

const SUMMARY_STYLE_HINTS: Record<SummaryStyle, string> = {
	sharp: "结论先行，提取关键数据、版本变化与核心差异，去除「本文介绍了」等模板套话。",
	deep: "偏重原理解析、技术/商业权衡与隐藏假设，适合深度阅读与长文精读。",
	plain: "用通俗自然的语言解释复杂概念，减少行话，适合跨领域快速浏览。",
};

const DIGEST_TIMEZONE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "Asia/Shanghai", label: "Asia/Shanghai（北京时间 UTC+8）" },
	{ value: "Asia/Tokyo", label: "Asia/Tokyo（东京 UTC+9）" },
	{ value: "Asia/Singapore", label: "Asia/Singapore（新加坡 UTC+8）" },
	{ value: "UTC", label: "UTC（协调世界时）" },
	{ value: "America/New_York", label: "America/New_York（美东时间）" },
	{ value: "America/Los_Angeles", label: "America/Los_Angeles（美西时间）" },
	{ value: "Europe/London", label: "Europe/London（伦敦时间）" },
	{ value: "Europe/Berlin", label: "Europe/Berlin（中欧时间）" },
];

function normalizeSettingsForm(settings: AppSettings): AppSettings {
	const resolvedPrefs = resolveInitialReaderPrefs(settings.reader_prefs);
	return {
		...settings,
		summary_style: settings.summary_style || "sharp",
		summary_focus: settings.summary_focus ?? "",
		digest_timezone: settings.digest_timezone || "Asia/Shanghai",
		dedup_enabled: settings.dedup_enabled === "false" ? "false" : "true",
		dedup_sensitivity:
			settings.dedup_sensitivity === "strict" || settings.dedup_sensitivity === "aggressive"
				? settings.dedup_sensitivity
				: "balanced",
		dedup_window_hours: settings.dedup_window_hours || "72",
		dedup_keep_aggregator_links: settings.dedup_keep_aggregator_links === "false" ? "false" : "true",
		dedup_semantic_enabled: settings.dedup_semantic_enabled === "false" ? "false" : "true",
		dedup_llm_tiebreaker_enabled: settings.dedup_llm_tiebreaker_enabled === "true" ? "true" : "false",
		seen_decay_hours: settings.seen_decay_hours || "24",
		seen_4star_decay_hours: settings.seen_4star_decay_hours || "72",
		reader_prefs: JSON.stringify(resolvedPrefs),
	};
}

const instantBadgeClass =
	"inline-flex items-center rounded-full border border-emerald-200/90 bg-emerald-50/90 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-950/40 dark:text-emerald-300";
const saveRequiredBadgeClass =
	"inline-flex items-center rounded-full border border-amber-200/90 bg-amber-50/90 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:border-amber-500/30 dark:bg-amber-950/40 dark:text-amber-300";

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
	const { open, closeAnimated } = useSelfAnimatedModal(onClose);
	const queryClient = useQueryClient();
	const [activeTab, setActiveTab] = useState<SettingsTab>("noise");
	const initialForm = useMemo(() => normalizeSettingsForm(settings), [settings]);
	const [form, setForm] = useState<AppSettings>(initialForm);
	const [saving, setSaving] = useState(false);
	const [simulating, setSimulating] = useState(false);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<number | null>(null);

	// Profile evolution state
	const [evolving, setEvolving] = useState(false);
	const [evolution, setEvolution] = useState<ProfileEvolutionSuggestion | null>(null);

	// Auto decay manual trigger state
	const [runningDecay, setRunningDecay] = useState(false);

	// Dedup stats & manual backfill state
	const dedupStatsQuery = useQuery({
		queryKey: ["dedup-stats"],
		queryFn: api.getDedupStats,
	});
	const [runningBackfill, setRunningBackfill] = useState<"preview" | "apply" | null>(null);
	const [backfillSummary, setBackfillSummary] = useState<{
		dryRun: boolean;
		scanned: number;
		merged: number;
		clustersCreated: number;
	} | null>(null);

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
	const [togglingRuleId, setTogglingRuleId] = useState<string | null>(null);
	const [deletingRule, setDeletingRule] = useState<FilterRule | null>(null);
	const [deletingRuleBusy, setDeletingRuleBusy] = useState(false);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) {
				window.clearTimeout(copyTimerRef.current);
			}
		};
	}, []);

	const readerPrefs = useMemo(
		() => sanitizeReaderPrefs(parseReaderPrefsJson(form.reader_prefs)),
		[form.reader_prefs],
	);

	const updateReaderPrefsForm = useCallback((patch: Partial<ReaderPreferences>) => {
		setForm((prev) => {
			const currentPrefs = sanitizeReaderPrefs(parseReaderPrefsJson(prev.reader_prefs));
			const nextPrefs = sanitizeReaderPrefs({ ...currentPrefs, ...patch });
			return { ...prev, reader_prefs: JSON.stringify(nextPrefs) };
		});
	}, []);

	const isDirty = useMemo(
		() => (Object.keys(initialForm) as Array<keyof AppSettings>).some((key) => form[key] !== initialForm[key]),
		[form, initialForm],
	);

	const handleResetForm = () => {
		setForm(initialForm);
		onNotify("已还原未保存的配置变更");
	};

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		setSaving(true);
		try {
			const normalizedPrefs = sanitizeReaderPrefs(parseReaderPrefsJson(form.reader_prefs));
			const serializedPrefs = JSON.stringify(normalizedPrefs);
			const payload: SettingsUpdate = {
				...form,
				summary_style: form.summary_style,
				summary_focus: form.summary_focus.slice(0, 200),
				digest_timezone: form.digest_timezone,
				reader_prefs: serializedPrefs,
			};
			await api.updateSettings(payload);
			if (typeof window !== "undefined") {
				try {
					localStorage.setItem(READER_PREFS_STORAGE_KEY, serializedPrefs);
					localStorage.setItem(LIST_DENSITY_STORAGE_KEY, normalizedPrefs.listDensity);
					window.dispatchEvent(new CustomEvent(READER_PREFS_EVENT, { detail: normalizedPrefs }));
				} catch {
					// Ignore storage quota errors
				}
			}
			onNotify("全局设置已保存");
			onSaved();
			closeAnimated();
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

	const handleRunDedupBackfill = async (dryRun: boolean) => {
		setRunningBackfill(dryRun ? "preview" : "apply");
		try {
			let cursor: string | undefined;
			let totalScanned = 0;
			let totalMerged = 0;
			let totalClusters = 0;
			const maxBatches = 8;

			for (let i = 0; i < maxBatches; i++) {
				const res: DedupBackfillResult = await api.runDedupBackfill({
					days: 7,
					dryRun,
					cursor,
					limit: 200,
				});
				totalScanned += res.scanned;
				totalMerged += res.merged;
				totalClusters += res.clusters_created;
				if (res.done || !res.next_cursor) break;
				cursor = res.next_cursor;
			}

			setBackfillSummary({
				dryRun,
				scanned: totalScanned,
				merged: totalMerged,
				clustersCreated: totalClusters,
			});

			if (dryRun) {
				onNotify(
					totalMerged > 0
						? `预览完成：扫描近 7 天 ${totalScanned} 篇，发现 ${totalMerged} 篇可合并重复`
						: `预览完成：扫描近 7 天 ${totalScanned} 篇，暂未发现新的重复文章`,
				);
			} else {
				onNotify(
					totalMerged > 0
						? `已扫描近 7 天 ${totalScanned} 篇：合并 ${totalMerged} 篇重复文章（涉及 ${totalClusters} 组）`
						: `已扫描近 7 天 ${totalScanned} 篇，暂未发现新的重复文章`,
				);
				queryClient.invalidateQueries({ queryKey: ["dedup-stats"] });
				onSaved();
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "扫描去重失败", "error");
		} finally {
			setRunningBackfill(null);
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
			onNotify("过滤规则已添加并即时生效");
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
			onNotify("已添加常见噪音屏蔽规则并即时生效");
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "添加预设失败", "error");
		} finally {
			setAddingRule(false);
		}
	};

	const handleToggleRule = async (rule: FilterRule) => {
		if (togglingRuleId === rule.id) return;
		setTogglingRuleId(rule.id);
		try {
			await api.updateRule(rule.id, { is_enabled: rule.is_enabled !== 1 });
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "切换规则状态失败", "error");
		} finally {
			setTogglingRuleId(null);
		}
	};

	const executeDeleteRule = async () => {
		if (!deletingRule) return;
		setDeletingRuleBusy(true);
		try {
			await api.deleteRule(deletingRule.id);
			queryClient.invalidateQueries({ queryKey: ["filter-rules"] });
			onNotify(`已删除规则「${deletingRule.name}」`);
			setDeletingRule(null);
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "删除规则失败", "error");
		} finally {
			setDeletingRuleBusy(false);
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
		const text = form.newsletter_address.trim();
		if (!text) {
			onNotify("请先填写收件地址", "error");
			return;
		}
		const markCopied = () => {
			setCopied(true);
			onNotify("已复制 Newsletter 收件地址");
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
		};

		try {
			if (navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(text);
				markCopied();
				return;
			}
			throw new Error("Clipboard API unavailable");
		} catch {
			try {
				const textarea = document.createElement("textarea");
				textarea.value = text;
				textarea.setAttribute("readonly", "");
				textarea.style.position = "fixed";
				textarea.style.opacity = "0";
				document.body.appendChild(textarea);
				textarea.select();
				const ok = document.execCommand("copy");
				document.body.removeChild(textarea);
				if (!ok) throw new Error("execCommand copy failed");
				markCopied();
			} catch {
				onNotify("复制失败，请手动选中地址复制", "error");
			}
		}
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
		<>
			<ModalShell
				open={open}
				title="阅读器设置 · 降噪、AI、显示与邮件"
				headerBadge={
					isDirty ? (
						<span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/80 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-300">
							<span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
							未保存变更
						</span>
					) : null
				}
				onClose={closeAnimated}
				onSubmit={handleSave}
				scrollResetKey={activeTab}
				dirty={isDirty}
				busy={saving}
				disableEscape={Boolean(deletingRule)}
				maxWidthClass="max-w-2xl"
				subheader={
					<SegmentedControl<SettingsTab>
						options={SETTINGS_TABS}
						value={activeTab}
						onChange={setActiveTab}
						size="md"
						ariaLabel="设置分组"
						className="w-full"
					/>
				}
				footer={
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex min-w-0 items-center gap-2 text-[11px]">
							{isDirty ? (
								<>
									<span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
										<span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
										<span>有未保存的配置改动</span>
									</span>
									<button
										type="button"
										disabled={saving}
										onClick={handleResetForm}
										className="rounded-md px-1.5 py-0.5 font-medium text-stone-500 underline-offset-2 transition hover:bg-stone-100 hover:text-stone-800 hover:underline active:scale-[0.97] disabled:opacity-50 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-200"
									>
										还原
									</button>
								</>
							) : (
								<span className="text-stone-400 dark:text-stone-500">
									过滤规则与测试操作即时生效；其余配置修改后点击保存
								</span>
							)}
						</div>
						<div className="flex items-center gap-2.5">
							<ModalCancelButton disabled={saving}>{isDirty ? "取消" : "关闭"}</ModalCancelButton>
							<button type="submit" disabled={saving} className={primaryBtnClass}>
								{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
								<span>保存设置</span>
							</button>
						</div>
					</div>
				}
			>
				<div className="space-y-5">
					{activeTab === "noise" && (
						<div className="space-y-5">
							{/* 1. Personal Interest Profile */}
							<div className="space-y-3 rounded-xl border border-orange-200/80 bg-orange-50/40 p-4 dark:border-orange-500/25 dark:bg-orange-950/15">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div>
										<div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-orange-800 dark:text-orange-300">
											<Sparkles className="h-3.5 w-3.5" />
											<span>个人兴趣画像（直接影响 AI 推荐度评分）</span>
											<span className={saveRequiredBadgeClass}>需点击保存</span>
										</div>
										<p className="mt-0.5 text-[11px] text-orange-900/70 dark:text-orange-200/70">
											同样一次 AI 摘要调用，会按你的关注/屏蔽偏好打分，让 4★+ 精选真正符合你的口味。
										</p>
									</div>
									<button
										type="button"
										onClick={handleEvolveProfile}
										disabled={evolving}
										className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white transition hover:bg-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50"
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
												className="rounded px-1.5 py-0.5 text-stone-400 transition hover:text-stone-700 active:scale-[0.97] dark:hover:text-stone-200"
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
												className="flex h-7 items-center gap-1 rounded-lg bg-emerald-600 px-3 text-[11px] font-semibold text-white transition hover:bg-emerald-700 active:scale-[0.97]"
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
										<div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
											<Filter className="h-3.5 w-3.5 text-orange-500" />
											<span>入库前规则过滤器（零 AI 成本降噪）</span>
											<span className={instantBadgeClass}>即时生效</span>
										</div>
										<p className="mt-0.5 text-[11px] text-stone-500 dark:text-stone-400">
											规则的添加、启停与删除会立即保存生效，无需点击底部保存按钮。屏蔽命中直接跳过 AI；必看优先直达未读流。
										</p>
									</div>
									<div className="flex items-center gap-1.5">
										{rules.length === 0 && !rulesQuery.isError && (
											<button
												type="button"
												onClick={handleAddStarterNoisePreset}
												disabled={addingRule}
												className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
											>
												<Plus className="h-3 w-3" />
												<span>常见噪音词预设</span>
											</button>
										)}
										<button
											type="button"
											onClick={handleApplyRules}
											disabled={applyingRules || rules.length === 0}
											className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
										>
											{applyingRules && <Loader2 className="h-3 w-3 animate-spin" />}
											<span>应用到近 7 天文章</span>
										</button>
									</div>
								</div>

								{rulesQuery.isError && (
									<div className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300">
										<span>加载过滤规则失败，请重试。</span>
										<button
											type="button"
											onClick={() => rulesQuery.refetch()}
											className="rounded-md bg-white px-2 py-0.5 text-[11px] font-semibold text-red-700 shadow-2xs transition hover:bg-red-50 active:scale-[0.97] dark:bg-stone-900 dark:text-red-300"
										>
											重试
										</button>
									</div>
								)}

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
														disabled={togglingRuleId === rule.id}
														onChange={() => handleToggleRule(rule)}
														aria-label={`启用或停用规则 ${rule.name}`}
														title="启用/停用规则（即时生效）"
														className="accent-orange-500"
													/>
													<button
														type="button"
														onClick={() => setDeletingRule(rule)}
														aria-label={`删除规则 ${rule.name}`}
														title="删除规则"
														className="flex h-6 w-6 items-center justify-center rounded text-stone-400 transition hover:bg-red-50 hover:text-red-600 active:scale-[0.97] dark:hover:bg-red-950/40"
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
											className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-stone-900 px-3 text-xs font-semibold text-white transition hover:bg-stone-800 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:bg-orange-500 dark:hover:bg-orange-600"
										>
											{addingRule ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
											<span>添加规则</span>
										</button>
									</div>
								</div>
							</div>

							{/* 2.5. Cross-Feed Article Deduplication */}
							<div className="space-y-3.5 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div>
										<div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
											<Layers className="h-3.5 w-3.5 text-orange-500" />
											<span>跨源文章去重</span>
											<span className={saveRequiredBadgeClass}>配置需保存</span>
											{dedupStatsQuery.data && (
												<span className="rounded-full bg-stone-200/75 px-2 py-0.5 text-[10px] font-medium text-stone-600 tabular-nums dark:bg-stone-700/80 dark:text-stone-300">
													已合并 {dedupStatsQuery.data.total_duplicates} 篇 · {dedupStatsQuery.data.total_clusters} 组
												</span>
											)}
										</div>
										<p className="mt-0.5 text-[11px] text-stone-500 dark:text-stone-400">
											自动将多源转载、同链重复与改写报道折叠为主文章，复用 AI 摘要并同步已读状态，支持随时展开对比或拆分。
										</p>
									</div>
								</div>

								<label className="flex cursor-pointer items-start gap-2.5 text-xs text-stone-700 dark:text-stone-300">
									<input
										type="checkbox"
										checked={form.dedup_enabled === "true"}
										onChange={(e) =>
											setForm({ ...form, dedup_enabled: e.target.checked ? "true" : "false" })
										}
										className="mt-0.5 accent-orange-500"
									/>
									<span>启用跨源文章自动去重与聚合（新入库与全文提取后自动执行）</span>
								</label>

								<div className={`space-y-3 ${form.dedup_enabled === "false" ? "opacity-55" : ""}`}>
									<div>
										<label className={labelClass}>去重灵敏度</label>
										<SegmentedControl<DedupSensitivity>
											options={DEDUP_SENSITIVITY_OPTIONS}
											value={form.dedup_sensitivity}
											onChange={(dedup_sensitivity) => setForm({ ...form, dedup_sensitivity })}
											size="sm"
											ariaLabel="去重灵敏度"
											className="w-full"
										/>
										<p className="mt-1.5 text-[11px] leading-snug text-stone-500 dark:text-stone-400">
											{DEDUP_SENSITIVITY_HINTS[form.dedup_sensitivity]}
										</p>
									</div>

									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
										<div>
											<label className={labelClass}>去重比对时间窗口</label>
											<select
												value={form.dedup_window_hours}
												onChange={(e) => setForm({ ...form, dedup_window_hours: e.target.value })}
												className={inputClass}
											>
												{!DEDUP_WINDOW_OPTIONS.some((opt) => opt.value === form.dedup_window_hours) && (
													<option value={form.dedup_window_hours}>{form.dedup_window_hours} 小时</option>
												)}
												{DEDUP_WINDOW_OPTIONS.map((opt) => (
													<option key={opt.value} value={opt.value}>
														{opt.label}
													</option>
												))}
											</select>
										</div>
										<div className="flex flex-col justify-center space-y-2 rounded-xl border border-stone-200/70 bg-white/75 px-3 py-2.5 text-xs text-stone-700 dark:border-stone-700/70 dark:bg-stone-900/60 dark:text-stone-300">
											<label className="flex cursor-pointer items-center gap-2">
												<input
													type="checkbox"
													checked={form.dedup_keep_aggregator_links === "true"}
													onChange={(e) =>
														setForm({
															...form,
															dedup_keep_aggregator_links: e.target.checked ? "true" : "false",
														})
													}
													className="accent-orange-500"
												/>
												<span>保留聚合源讨论链接（如 HN / V2EX）</span>
											</label>
											<label className="flex cursor-pointer items-center gap-2">
												<input
													type="checkbox"
													checked={form.dedup_semantic_enabled === "true"}
													onChange={(e) =>
														setForm({
															...form,
															dedup_semantic_enabled: e.target.checked ? "true" : "false",
														})
													}
													className="accent-orange-500"
												/>
												<span>启用语义去重（Workers AI + Vectorize）</span>
											</label>
											<label className="flex cursor-pointer items-center gap-2">
												<input
													type="checkbox"
													checked={form.dedup_llm_tiebreaker_enabled === "true"}
													onChange={(e) =>
														setForm({
															...form,
															dedup_llm_tiebreaker_enabled: e.target.checked ? "true" : "false",
														})
													}
													className="accent-orange-500"
												/>
												<span>灰区交由 LLM 复核（减少系列/后续误合并）</span>
											</label>
										</div>
									</div>

									<div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200/70 pt-3 dark:border-stone-700/70">
										<span className="text-[11px] text-stone-500 dark:text-stone-400">
											对已入库的历史文章执行离线扫描（不覆盖星标与手动拆分项）
										</span>
										<div className="flex items-center gap-1.5">
											<button
												type="button"
												onClick={() => void handleRunDedupBackfill(true)}
												disabled={runningBackfill !== null}
												className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-600 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
											>
												{runningBackfill === "preview" && <Loader2 className="h-3 w-3 animate-spin" />}
												<span>预览近 7 天</span>
											</button>
											<button
												type="button"
												onClick={() => void handleRunDedupBackfill(false)}
												disabled={runningBackfill !== null}
												className="flex h-7 items-center gap-1 rounded-lg bg-stone-900 px-2.5 text-[11px] font-semibold text-white transition hover:bg-stone-800 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:bg-orange-500 dark:hover:bg-orange-600"
											>
												{runningBackfill === "apply" && <Loader2 className="h-3 w-3 animate-spin" />}
												<span>扫描并合并近 7 天重复文章</span>
											</button>
										</div>
									</div>

									{backfillSummary && (
										<div className="rounded-lg border border-orange-200/70 bg-orange-50/60 px-3 py-2 text-[11px] text-orange-900 tabular-nums dark:border-orange-500/25 dark:bg-orange-950/25 dark:text-orange-200">
											{backfillSummary.dryRun ? "预览结果" : "扫描完成"}：共检查{" "}
											<strong>{backfillSummary.scanned}</strong> 篇文章，
											{backfillSummary.dryRun ? "预计可合并" : "已合并"}{" "}
											<strong>{backfillSummary.merged}</strong> 篇重复（新增{" "}
											<strong>{backfillSummary.clustersCreated}</strong> 个合并组）。
										</div>
									)}
								</div>
							</div>

							{/* 3. Low-Score Time Decay */}
							<div className="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
										<Clock className="h-3.5 w-3.5 text-orange-500" />
										<span>低分文章时间衰减自动已读</span>
										<span className={saveRequiredBadgeClass}>配置需保存</span>
									</div>
									<button
										type="button"
										onClick={handleRunDecayNow}
										disabled={runningDecay}
										className="flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-700 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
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

								<div className="grid grid-cols-1 gap-3 border-t border-stone-200/70 pt-3 sm:grid-cols-2 dark:border-stone-800">
									<div>
										<label className={labelClass}>已曝光未读 ≤3★ 软归档（小时，0 关闭）</label>
										<input
											type="number"
											min={0}
											max={720}
											value={form.seen_decay_hours}
											onChange={(e) => setForm({ ...form, seen_decay_hours: e.target.value })}
											className={inputClass}
										/>
									</div>
									<div>
										<label className={labelClass}>已曝光未读 4★ 软归档（小时，0 关闭）</label>
										<input
											type="number"
											min={0}
											max={720}
											value={form.seen_4star_decay_hours}
											onChange={(e) => setForm({ ...form, seen_4star_decay_hours: e.target.value })}
											className={inputClass}
										/>
										<p className="mt-1 text-[11px] text-stone-400 dark:text-stone-500">
											仅针对列表中已看过标题却未打开的文章；永不归档 5★、星标与必看规则。
										</p>
									</div>
								</div>
							</div>
						</div>
					)}

					{activeTab === "ai" && (
						<div className="space-y-4">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<h4 className="text-[11px] font-semibold tracking-wider text-stone-400 uppercase dark:text-stone-500">
										AI 摘要、额度护栏与翻译配置
									</h4>
									<span className={saveRequiredBadgeClass}>需点击保存</span>
								</div>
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

							{/* Summary Style & Focus Preferences */}
							<div className="space-y-3.5 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
								<div>
									<label className={labelClass}>AI 摘要风格</label>
									<SegmentedControl<SummaryStyle>
										options={SUMMARY_STYLE_OPTIONS}
										value={form.summary_style}
										onChange={(summary_style) => setForm({ ...form, summary_style })}
										size="sm"
										ariaLabel="AI 摘要风格"
										className="w-full"
									/>
									<p className="mt-1.5 text-[11px] leading-snug text-stone-500 dark:text-stone-400">
										{SUMMARY_STYLE_HINTS[form.summary_style]}
									</p>
								</div>

								<div>
									<div className="mb-1.5 flex items-center justify-between gap-2">
										<label htmlFor="settings-summary-focus" className="text-xs font-medium text-stone-600 dark:text-stone-300">
											摘要侧重指令（可选）
										</label>
										<span className="text-[11px] tabular-nums text-stone-400 dark:text-stone-500">
											{form.summary_focus.length} / 200
										</span>
									</div>
									<input
										id="settings-summary-focus"
										type="text"
										maxLength={200}
										placeholder="例如：关注架构权衡、性能基准与可落地实践"
										value={form.summary_focus}
										onChange={(e) => setForm({ ...form, summary_focus: e.target.value.slice(0, 200) })}
										className={inputClass}
									/>
									<p className="mt-1 text-[11px] leading-snug text-stone-400 dark:text-stone-500">
										附加给每篇自动/手动摘要的提取关注点（最多 200 字，留空则仅按文章体裁与兴趣画像自适应）
									</p>
								</div>
							</div>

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
									<label className={labelClass}>简报日期时区</label>
									<select
										value={form.digest_timezone}
										onChange={(e) => setForm({ ...form, digest_timezone: e.target.value })}
										className={inputClass}
									>
										{DIGEST_TIMEZONE_OPTIONS.map((opt) => (
											<option key={opt.value} value={opt.value}>
												{opt.label}
											</option>
										))}
										{form.digest_timezone &&
											!DIGEST_TIMEZONE_OPTIONS.some((opt) => opt.value === form.digest_timezone) && (
												<option value={form.digest_timezone}>{form.digest_timezone}（自定义）</option>
											)}
									</select>
								</div>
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

							{/* Runtime Capabilities */}
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-stone-50/80 px-3.5 py-2.5 text-[11px] text-stone-500 dark:bg-stone-800/50 dark:text-stone-400">
								<span>Browser Run: {capabilities.hasBrowserBinding ? "✅ 已绑定" : "⚠️ 未绑定"}</span>
								<span className="text-stone-300 dark:text-stone-700">·</span>
								<span>Vectorize 语义索引: {capabilities.hasVectorizeBinding ? "✅ 已绑定" : "⚠️ 未绑定"}</span>
								<span className="text-stone-300 dark:text-stone-700">·</span>
								<span>图片代理签名: {capabilities.hasImageProxySecret ? "✅ 已启用" : "⚠️ 未设 Secret"}</span>
								<span className="text-stone-300 dark:text-stone-700">·</span>
								<span>AI Gateway: {capabilities.hasAiGateway ? "✅ 已配置" : "直连模式"}</span>
							</div>
						</div>
					)}

					{activeTab === "display" && (
						<div className="space-y-4">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex flex-wrap items-center gap-2">
									<div className="flex items-center gap-1.5 text-xs font-bold text-stone-800 dark:text-stone-100">
										<Type className="h-3.5 w-3.5 text-orange-500" />
										<span>阅读排版与显示偏好（支持跨设备云同步）</span>
									</div>
									<span className={saveRequiredBadgeClass}>需点击保存</span>
								</div>
								<button
									type="button"
									onClick={() => updateReaderPrefsForm(DEFAULT_READER_DISPLAY_PREFS)}
									className="inline-flex h-7 items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-stone-600 transition hover:border-orange-300 hover:text-orange-600 active:scale-[0.97] dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
								>
									<RotateCcw className="h-3 w-3" />
									<span>恢复默认排版</span>
								</button>
							</div>

							{/* Paper Theme Selector */}
							<div className="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
								<div>
									<label className={labelClass}>默认纸张主题</label>
									<div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
										{PAPER_THEME_OPTIONS.map((opt) => {
											const active = readerPrefs.paperTheme === opt.value;
											return (
												<button
													key={opt.value}
													type="button"
													onClick={() => updateReaderPrefsForm({ paperTheme: opt.value })}
													className={`flex flex-col items-center gap-1.5 rounded-xl border px-2 py-2.5 text-xs font-medium transition active:scale-[0.97] ${
														active
															? "border-orange-500 bg-orange-50/80 text-orange-700 shadow-2xs dark:bg-orange-500/15 dark:text-orange-300"
															: "border-stone-200/90 bg-white text-stone-600 hover:border-stone-300 hover:text-stone-900 dark:border-stone-700/80 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-stone-600"
													}`}
												>
													<span
														className={`h-5 w-5 rounded-full border border-stone-300/90 shadow-2xs dark:border-stone-600 ${opt.swatchClass}`}
													/>
													<span>{opt.label}</span>
												</button>
											);
										})}
									</div>
								</div>

								{/* Font Family & Font Size */}
								<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
									<div>
										<label className={labelClass}>默认正文字体</label>
										<SegmentedControl<ReaderFontFamily>
											options={FONT_FAMILY_OPTIONS}
											value={readerPrefs.fontFamily}
											onChange={(fontFamily) => updateReaderPrefsForm({ fontFamily })}
											size="sm"
											ariaLabel="默认正文字体"
											className="w-full"
										/>
									</div>
									<div>
										<label className={labelClass}>默认字号</label>
										<SegmentedControl<ReaderFontSize>
											options={FONT_SIZE_OPTIONS}
											value={readerPrefs.fontSize}
											onChange={(fontSize) => updateReaderPrefsForm({ fontSize })}
											size="sm"
											ariaLabel="默认字号"
											className="w-full"
										/>
									</div>
								</div>

								{/* Line Height & Reading Width */}
								<div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
									<div>
										<label className={labelClass}>默认行高</label>
										<SegmentedControl<ReaderLineHeight>
											options={LINE_HEIGHT_OPTIONS}
											value={readerPrefs.lineHeight}
											onChange={(lineHeight) => updateReaderPrefsForm({ lineHeight })}
											size="sm"
											ariaLabel="默认行高"
											className="w-full"
										/>
									</div>
									<div>
										<label className={labelClass}>正文阅读宽度</label>
										<SegmentedControl<ReaderWidth>
											options={READER_WIDTH_OPTIONS}
											value={readerPrefs.width}
											onChange={(width) => updateReaderPrefsForm({ width })}
											size="sm"
											ariaLabel="正文阅读宽度"
											className="w-full"
										/>
									</div>
								</div>

								{/* Live Typography Preview */}
								<div
									className={`reader-paper-${readerPrefs.paperTheme} rounded-xl border p-3.5 transition-colors`}
									style={{
										backgroundColor: "var(--reader-bg)",
										borderColor: "var(--reader-border)",
										color: "var(--reader-text)",
										fontFamily:
											readerPrefs.fontFamily === "serif"
												? 'Georgia, "Times New Roman", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", serif'
												: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif',
									}}
								>
									<div
										className="mb-1 text-[11px] font-medium"
										style={{ color: "var(--reader-muted)" }}
									>
										排版实时预览（正文与 AI 简报共用）
									</div>
									<p
										style={{
											fontSize: PREVIEW_FONT_SIZE[readerPrefs.fontSize],
											lineHeight: PREVIEW_LINE_HEIGHT[readerPrefs.lineHeight],
										}}
									>
										Cloudflare Workers 让 RSS 阅读器在边缘节点毫秒级响应，享受无广告干扰的沉浸式长文阅读体验。
									</p>
								</div>
							</div>

							{/* Dark Mode Images & List Density */}
							<div className="space-y-3.5 rounded-xl border border-stone-200/80 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-800/35">
								<div>
									<label className={labelClass}>暗色模式图片适配</label>
									<SegmentedControl<ReaderDarkImageMode>
										options={DARK_IMAGE_MODE_OPTIONS}
										value={readerPrefs.darkImageMode}
										onChange={(darkImageMode) => updateReaderPrefsForm({ darkImageMode })}
										size="sm"
										ariaLabel="暗色模式图片适配"
										className="w-full"
									/>
									<p className="mt-1.5 text-[11px] leading-snug text-stone-500 dark:text-stone-400">
										{DARK_IMAGE_MODE_HINTS[readerPrefs.darkImageMode]}
									</p>
								</div>

								<div>
									<label className={labelClass}>默认文章列表密度</label>
									<SegmentedControl<ReaderListDensity>
										options={LIST_DENSITY_OPTIONS}
										value={readerPrefs.listDensity}
										onChange={(listDensity) => updateReaderPrefsForm({ listDensity })}
										size="sm"
										ariaLabel="默认文章列表密度"
										className="w-full"
									/>
								</div>
							</div>

							{/* Reading Interaction Toggles */}
							<div className={checkboxBoxClass}>
								<label className="flex cursor-pointer items-start gap-2.5">
									<input
										type="checkbox"
										checked={readerPrefs.codeWrap}
										onChange={(e) => updateReaderPrefsForm({ codeWrap: e.target.checked })}
										className="mt-0.5 accent-orange-500"
									/>
									<span>
										代码块默认自动换行
										<span className="mt-0.5 block text-[11px] text-stone-500 dark:text-stone-400">
											开启后长代码与终端日志自动折行，避免移动端与窄屏下频繁横向滚动
										</span>
									</span>
								</label>
								<label className="flex cursor-pointer items-start gap-2.5">
									<input
										type="checkbox"
										checked={readerPrefs.defaultAiExpanded}
										onChange={(e) => updateReaderPrefsForm({ defaultAiExpanded: e.target.checked })}
										className="mt-0.5 accent-orange-500"
									/>
									<span>
										AI 摘要卡片默认展开
										<span className="mt-0.5 block text-[11px] text-stone-500 dark:text-stone-400">
											关闭后打开文章默认收起 AI 摘要卡片，直入正文首屏（随时可按 a 键展开）
										</span>
									</span>
								</label>
								<label className="flex cursor-pointer items-start gap-2.5">
									<input
										type="checkbox"
										checked={readerPrefs.showSidebarToc}
										onChange={(e) => updateReaderPrefsForm({ showSidebarToc: e.target.checked })}
										className="mt-0.5 accent-orange-500"
									/>
									<span>
										宽屏侧边栏显示文章大纲
										<span className="mt-0.5 block text-[11px] text-stone-500 dark:text-stone-400">
											在宽屏阅读包含多级标题的文章时固定展示右侧文章大纲，也可在阅读页随时一键收起或展开
										</span>
									</span>
								</label>
							</div>
						</div>
					)}

					{activeTab === "newsletter" && (
						<div className="rounded-xl border border-amber-200/80 bg-amber-50/60 p-4 dark:border-amber-500/25 dark:bg-amber-950/20">
							<div className="mb-2 flex flex-wrap items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300">
								<Mail className="h-4 w-4 shrink-0" />
								<span>Newsletter 邮件转 RSS（Cloudflare Email Routing）</span>
								<span className={instantBadgeClass}>复制 / 测试即时执行</span>
								<span className={saveRequiredBadgeClass}>修改地址需保存</span>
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
									className={`flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition active:scale-[0.97] ${
										copied
											? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-950/50 dark:text-emerald-300"
											: "border-amber-300/80 bg-white text-amber-800 hover:bg-amber-100/80 dark:border-amber-500/30 dark:bg-stone-900 dark:text-amber-200 dark:hover:bg-amber-950/50"
									}`}
								>
									{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
									<span>{copied ? "已复制" : "复制"}</span>
								</button>
							</div>
							<button
								type="button"
								onClick={handleSimulateNewsletter}
								disabled={simulating}
								className="mt-3 flex h-8 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-semibold text-white transition hover:bg-amber-700 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50"
							>
								{simulating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
								<span>发送一封测试 Newsletter（本地联调）</span>
							</button>
						</div>
					)}
				</div>
			</ModalShell>

			<ConfirmDialog
				open={Boolean(deletingRule)}
				title={deletingRule ? `删除过滤规则「${deletingRule.name}」？` : "删除过滤规则？"}
				description="删除后该规则将立即停止对新入库文章生效（已处理的历史文章不受影响）。"
				confirmLabel="确认删除"
				cancelLabel="取消"
				destructive
				busy={deletingRuleBusy}
				onConfirm={executeDeleteRule}
				onCancel={() => {
					if (!deletingRuleBusy) setDeletingRule(null);
				}}
			/>
		</>
	);
}
