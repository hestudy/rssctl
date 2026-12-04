import { AlertTriangle, Keyboard, Loader2, X } from "lucide-react";
import type React from "react";
import { useEffect, useId, useRef } from "react";
import { usePresence } from "../lib/motion";

export interface SegmentedOption<T extends string> {
	value: T;
	label: React.ReactNode;
	title?: string;
	disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
	options: ReadonlyArray<SegmentedOption<T>>;
	value: T;
	onChange: (value: T) => void;
	size?: "xs" | "sm" | "md";
	className?: string;
	ariaLabel?: string;
}

export function SegmentedControl<T extends string>({
	options,
	value,
	onChange,
	size = "sm",
	className = "",
	ariaLabel,
}: SegmentedControlProps<T>) {
	const count = options.length;
	const activeIndex = options.findIndex((opt) => opt.value === value);

	const containerRadius = size === "md" ? "rounded-xl p-1" : "rounded-lg p-0.5";
	const indicatorInset = size === "md" ? "inset-1" : "inset-0.5";
	const itemRadius = size === "md" ? "rounded-lg" : "rounded-md";
	const itemHeight =
		size === "xs"
			? "h-6 px-2 text-[11px]"
			: size === "md"
				? "h-8 px-3 text-xs font-semibold"
				: "h-7 px-2.5 text-xs font-medium";

	return (
		<div
			role="radiogroup"
			aria-label={ariaLabel}
			style={{ gridTemplateColumns: `repeat(${Math.max(1, count)}, minmax(0, 1fr))` }}
			className={`relative grid bg-stone-100 select-none dark:bg-stone-800/90 ${containerRadius} ${className}`}
		>
			{count > 0 && activeIndex >= 0 && (
				<div aria-hidden="true" className={`pointer-events-none absolute ${indicatorInset}`}>
					<div
						className={`h-full bg-white shadow-xs transition-transform duration-180 ease-[var(--ease-in-out-standard)] dark:bg-stone-700 ${itemRadius}`}
						style={{
							width: `${100 / count}%`,
							transform: `translateX(${activeIndex * 100}%)`,
						}}
					/>
				</div>
			)}

			{options.map((opt) => {
				const active = opt.value === value;
				return (
					<button
						key={opt.value}
						type="button"
						role="radio"
						aria-checked={active}
						title={opt.title}
						disabled={opt.disabled}
						onClick={() => {
							if (!opt.disabled && opt.value !== value) {
								onChange(opt.value);
							}
						}}
						className={`relative z-10 flex min-w-0 items-center justify-center gap-1 truncate transition-colors duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 ${itemRadius} ${itemHeight} ${
							active
								? "text-stone-900 dark:text-stone-50"
								: "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
						}`}
					>
						{opt.label}
					</button>
				);
			})}
		</div>
	);
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
	if (!container) return [];
	return Array.from(
		container.querySelectorAll<HTMLElement>(
			'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
		),
	).filter((el) => !el.hasAttribute("inert") && el.offsetParent !== null);
}

export interface ConfirmDialogProps {
	open: boolean;
	title: string;
	description?: React.ReactNode;
	confirmLabel?: string;
	cancelLabel?: string;
	destructive?: boolean;
	busy?: boolean;
	onConfirm: () => void | Promise<void>;
	onCancel: () => void;
}

export function ConfirmDialog({
	open,
	title,
	description,
	confirmLabel = "确认",
	cancelLabel = "取消",
	destructive = false,
	busy = false,
	onConfirm,
	onCancel,
}: ConfirmDialogProps) {
	const { mounted, state } = usePresence(open, 160);
	const panelRef = useRef<HTMLDivElement | null>(null);
	const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
	const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
	const titleId = useId();
	const descId = useId();

	useEffect(() => {
		if (!open) return;
		const previousActive = document.activeElement as HTMLElement | null;
		const focusTarget = destructive ? cancelBtnRef.current : confirmBtnRef.current;
		const rafId = window.requestAnimationFrame(() => {
			focusTarget?.focus();
		});

		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				if (!busy) onCancel();
				return;
			}
			if (e.key === "Tab") {
				const focusables = getFocusableElements(panelRef.current);
				if (focusables.length === 0) return;
				const first = focusables[0];
				const last = focusables[focusables.length - 1];
				if (e.shiftKey && document.activeElement === first) {
					e.preventDefault();
					last.focus();
				} else if (!e.shiftKey && document.activeElement === last) {
					e.preventDefault();
					first.focus();
				}
			}
		};

		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.cancelAnimationFrame(rafId);
			window.removeEventListener("keydown", onKeyDown, true);
			if (previousActive && typeof previousActive.focus === "function") {
				previousActive.focus();
			}
		};
	}, [open, busy, destructive, onCancel]);

	if (!mounted) return null;
	const isExiting = state === "exiting";

	return (
		<div
			className={`fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs ${
				isExiting ? "anim-backdrop-exit" : "anim-backdrop-enter"
			}`}
			onClick={() => {
				if (!busy) onCancel();
			}}
		>
			<div
				ref={panelRef}
				role="alertdialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={description ? descId : undefined}
				onClick={(e) => e.stopPropagation()}
				className={`max-h-[85dvh] w-full max-w-sm overflow-y-auto overscroll-contain rounded-2xl border border-stone-200/80 bg-white p-5 shadow-2xl sm:p-6 dark:border-stone-800 dark:bg-stone-900 ${
					isExiting ? "anim-modal-exit" : "anim-modal-enter"
				}`}
			>
				<div className="flex items-start gap-3">
					{destructive && (
						<div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-50 text-red-600 dark:bg-red-950/60 dark:text-red-400">
							<AlertTriangle className="h-4.5 w-4.5" />
						</div>
					)}
					<div className="min-w-0 flex-1">
						<h3 id={titleId} className="text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							{title}
						</h3>
						{description && (
							<div id={descId} className="mt-1.5 text-xs leading-relaxed text-stone-600 dark:text-stone-400">
								{description}
							</div>
						)}
					</div>
				</div>

				<div className="mt-5 flex items-center justify-end gap-2">
					<button
						ref={cancelBtnRef}
						type="button"
						disabled={busy}
						onClick={onCancel}
						className="flex h-9 items-center justify-center rounded-xl px-4 text-xs font-semibold text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						{cancelLabel}
					</button>
					<button
						ref={confirmBtnRef}
						type="button"
						disabled={busy}
						onClick={onConfirm}
						className={`flex h-9 items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-semibold text-white shadow-xs transition active:scale-[0.97] disabled:opacity-50 ${
							destructive
								? "bg-red-600 hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500"
								: "bg-orange-500 hover:bg-orange-600"
						}`}
					>
						{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>{confirmLabel}</span>
					</button>
				</div>
			</div>
		</div>
	);
}

export interface ShortcutsModalProps {
	open: boolean;
	onClose: () => void;
}

interface ShortcutItem {
	keys: string[];
	secondaryKeys?: string[];
	label: string;
}

interface ShortcutGroup {
	title: string;
	items: ShortcutItem[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
	{
		title: "文章导航",
		items: [
			{ keys: ["j"], label: "下一篇文章" },
			{ keys: ["k"], label: "上一篇文章" },
			{ keys: ["Space"], secondaryKeys: ["Shift", "Space"], label: "正文向下 / 向上翻页" },
			{ keys: ["Esc"], label: "关闭弹窗 / 清空搜索 / 返回列表" },
		],
	},
	{
		title: "高频阅读操作",
		items: [
			{ keys: ["m"], label: "切换已读 / 未读状态" },
			{ keys: ["s"], label: "星标收藏 / 取消收藏" },
			{ keys: ["x"], label: "标记不感兴趣（优化画像）" },
			{ keys: ["o"], label: "在新标签页打开原文" },
			{ keys: ["t"], label: "切换原文 / 双语翻译" },
			{ keys: ["f"], label: "抓取全文" },
			{ keys: ["a"], label: "展开 / 折叠 AI 摘要卡片" },
			{ keys: ["r"], label: "刷新当前视图 / 订阅源" },
			{ keys: ["u"], label: "切换「仅看未读」筛选" },
			{ keys: ["Shift", "A"], label: "当前视图全部标为已读" },
		],
	},
	{
		title: "界面与搜索",
		items: [
			{ keys: ["z"], label: "专注 / 沉浸阅读模式（隐藏侧栏与文章列表）" },
			{ keys: ["["], label: "折叠 / 展开左侧订阅栏" },
			{ keys: ["/"], label: "聚焦文章搜索框" },
			{ keys: ["?"], label: "打开 / 关闭此快捷键面板" },
		],
	},
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
	const { mounted, state } = usePresence(open, 160);
	const panelRef = useRef<HTMLDivElement | null>(null);
	const closeBtnRef = useRef<HTMLButtonElement | null>(null);
	const titleId = useId();

	useEffect(() => {
		if (!open) return;
		const previousActive = document.activeElement as HTMLElement | null;
		const rafId = window.requestAnimationFrame(() => {
			closeBtnRef.current?.focus();
		});

		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" || e.key === "?") {
				e.preventDefault();
				e.stopPropagation();
				onClose();
				return;
			}
			if (e.key === "Tab") {
				const focusables = getFocusableElements(panelRef.current);
				if (focusables.length === 0) return;
				const first = focusables[0];
				const last = focusables[focusables.length - 1];
				if (e.shiftKey && document.activeElement === first) {
					e.preventDefault();
					last.focus();
				} else if (!e.shiftKey && document.activeElement === last) {
					e.preventDefault();
					first.focus();
				}
			}
		};

		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.cancelAnimationFrame(rafId);
			window.removeEventListener("keydown", onKeyDown, true);
			if (previousActive && typeof previousActive.focus === "function") {
				previousActive.focus();
			}
		};
	}, [open, onClose]);

	if (!mounted) return null;
	const isExiting = state === "exiting";

	return (
		<div
			className={`fixed inset-0 z-50 flex items-end justify-center bg-black/50 pt-6 backdrop-blur-xs sm:items-center sm:p-6 ${
				isExiting ? "anim-backdrop-exit" : "anim-backdrop-enter"
			}`}
			onClick={onClose}
		>
			<div
				ref={panelRef}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				onClick={(e) => e.stopPropagation()}
				className={`flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-stone-200/80 bg-white shadow-2xl sm:rounded-2xl dark:border-stone-800 dark:bg-stone-900 ${
					isExiting ? "anim-sheet-exit sm:anim-modal-exit" : "anim-sheet-enter sm:anim-modal-enter"
				}`}
			>
				<div className="flex shrink-0 items-center justify-between gap-3 border-b border-stone-100 px-5 py-4 sm:px-6 dark:border-stone-800/80">
					<div className="flex items-center gap-2">
						<Keyboard className="h-4 w-4 text-orange-500" />
						<h3 id={titleId} className="text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							键盘快捷键
						</h3>
					</div>
					<button
						ref={closeBtnRef}
						type="button"
						onClick={onClose}
						aria-label="关闭快捷键面板"
						className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-400 transition hover:bg-stone-100 hover:text-stone-700 active:scale-[0.96] dark:hover:bg-stone-800 dark:hover:text-stone-200"
					>
						<X className="h-4 w-4" />
					</button>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
					<div className="space-y-5">
						{SHORTCUT_GROUPS.map((group) => (
							<div key={group.title}>
								<h4 className="mb-2 text-[11px] font-semibold tracking-wider text-stone-400 uppercase dark:text-stone-500">
									{group.title}
								</h4>
								<div className="divide-y divide-stone-100 rounded-xl border border-stone-200/70 bg-stone-50/50 dark:divide-stone-800/70 dark:border-stone-800 dark:bg-stone-800/30">
									{group.items.map((item) => (
										<div key={item.label} className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs">
											<span className="text-stone-700 dark:text-stone-300">{item.label}</span>
											<span className="flex shrink-0 items-center gap-1">
												{item.keys.map((k, idx) => (
													<span key={`${k}-${idx}`} className="inline-flex items-center gap-1">
														{idx > 0 && <span className="text-[10px] text-stone-400">+</span>}
														<kbd className="inline-flex min-w-[22px] items-center justify-center rounded-md border border-stone-200/90 border-b-2 bg-white px-1.5 py-0.5 font-mono text-[11px] font-medium text-stone-700 shadow-2xs dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200">
															{k}
														</kbd>
													</span>
												))}
												{item.secondaryKeys && item.secondaryKeys.length > 0 && (
													<>
														<span className="px-0.5 text-[10px] text-stone-400">/</span>
														{item.secondaryKeys.map((k, idx) => (
															<span key={`alt-${k}-${idx}`} className="inline-flex items-center gap-1">
																{idx > 0 && <span className="text-[10px] text-stone-400">+</span>}
																<kbd className="inline-flex min-w-[22px] items-center justify-center rounded-md border border-stone-200/90 border-b-2 bg-white px-1.5 py-0.5 font-mono text-[11px] font-medium text-stone-700 shadow-2xs dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200">
																	{k}
																</kbd>
															</span>
														))}
													</>
												)}
											</span>
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>

				<div className="flex shrink-0 items-center justify-between border-t border-stone-100 bg-stone-50/70 px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] text-[11px] text-stone-400 sm:px-6 sm:py-3 dark:border-stone-800/80 dark:bg-stone-900/95 dark:text-stone-500">
					<span>按 ? 或 Esc 关闭</span>
					<button
						type="button"
						onClick={onClose}
						className="rounded-lg px-2.5 py-1 text-xs font-medium text-stone-600 transition hover:bg-stone-200/60 hover:text-stone-900 active:scale-[0.97] dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
					>
						关闭
					</button>
				</div>
			</div>
		</div>
	);
}
