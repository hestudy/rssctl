import {
	BookOpen,
	Calendar,
	Check,
	ChevronDown,
	Copy,
	FileText,
	Loader2,
	Menu,
	Newspaper,
	Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DigestRecord } from "../../shared/types";
import { renderMarkdownToHtml } from "../lib/markdown";
import { loadReaderPreferences, type ReaderPreferences } from "../lib/reader-dom";

interface DigestViewProps {
	digests: DigestRecord[];
	isLoading: boolean;
	isGenerating: boolean;
	onGenerate: () => void;
	onOpenMobileMenu: () => void;
	onOpenArticle?: (articleId: string) => void;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
	if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to legacy execCommand fallback
		}
	}
	if (typeof document === "undefined") return false;
	try {
		const textarea = document.createElement("textarea");
		textarea.value = text;
		textarea.setAttribute("readonly", "true");
		textarea.style.position = "fixed";
		textarea.style.opacity = "0";
		textarea.style.pointerEvents = "none";
		document.body.appendChild(textarea);
		textarea.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(textarea);
		return ok;
	} catch {
		return false;
	}
}

function DigestGeneratingSkeleton({
	maxWidthClass,
	isCustomPaper,
}: {
	maxWidthClass: string;
	isCustomPaper: boolean;
}) {
	const strongBar = isCustomPaper ? "bg-[var(--reader-border)]" : "bg-stone-200/90 dark:bg-stone-800";
	const softBar = isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70";
	return (
		<div className={`mx-auto w-full ${maxWidthClass} pb-20 transition-[max-width] duration-200`}>
			<div
				className={`mb-6 flex items-center gap-2.5 rounded-xl border px-4 py-3 text-xs ${
					isCustomPaper
						? ""
						: "border-orange-200/80 bg-orange-50/70 text-orange-800 dark:border-orange-500/25 dark:bg-orange-950/30 dark:text-orange-200"
				}`}
				style={
					isCustomPaper
						? {
								backgroundColor: "var(--reader-surface)",
								borderColor: "var(--reader-border)",
								color: "var(--reader-fg)",
							}
						: undefined
				}
			>
				<Loader2
					className="h-4 w-4 shrink-0 animate-spin text-orange-500"
					style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
				/>
				<span className="font-medium">AI 正在汇总近期高分精选文章并撰写今日简报，请稍候…</span>
			</div>

			<div className="animate-pulse space-y-6">
				{/* Title & meta skeleton */}
				<div
					className={`space-y-3 border-b pb-5 ${isCustomPaper ? "" : "border-stone-200/70 dark:border-stone-800/80"}`}
					style={isCustomPaper ? { borderColor: "var(--reader-border)" } : undefined}
				>
					<div className={`h-7 w-3/4 rounded-lg ${strongBar}`} />
					<div className="flex items-center gap-3">
						<div className={`h-3.5 w-24 rounded ${strongBar}`} />
						<div className={`h-3.5 w-32 rounded ${softBar}`} />
						<div className={`h-3.5 w-20 rounded ${softBar}`} />
					</div>
				</div>

				{/* Section 1 */}
				<div className="space-y-3">
					<div className={`h-5 w-2/5 rounded-md ${strongBar}`} />
					<div className="space-y-2">
						<div className={`h-3.5 w-full rounded ${softBar}`} />
						<div className={`h-3.5 w-11/12 rounded ${softBar}`} />
						<div className={`h-3.5 w-4/5 rounded ${softBar}`} />
					</div>
				</div>

				{/* Quote / highlight skeleton */}
				<div
					className={`rounded-r-xl border-l-3 px-4 py-3.5 ${
						isCustomPaper ? "" : "border-orange-300/70 bg-stone-100/80 dark:border-orange-500/40 dark:bg-stone-900/60"
					}`}
					style={
						isCustomPaper
							? { backgroundColor: "var(--reader-surface)", borderLeftColor: "var(--reader-accent)" }
							: undefined
					}
				>
					<div className="space-y-2">
						<div className={`h-3.5 w-5/6 rounded ${strongBar}`} />
						<div className={`h-3.5 w-2/3 rounded ${strongBar} opacity-75`} />
					</div>
				</div>

				{/* Section 2 bullet list */}
				<div className="space-y-3">
					<div className={`h-5 w-1/3 rounded-md ${strongBar}`} />
					<div className="space-y-2.5 pl-4">
						<div className={`h-3.5 w-full rounded ${softBar}`} />
						<div className={`h-3.5 w-10/12 rounded ${softBar}`} />
						<div className={`h-3.5 w-9/12 rounded ${softBar}`} />
					</div>
				</div>
			</div>
		</div>
	);
}

export function DigestView({
	digests,
	isLoading,
	isGenerating,
	onGenerate,
	onOpenMobileMenu,
	onOpenArticle,
}: DigestViewProps) {
	const [selectedDate, setSelectedDate] = useState<string | null>(null);
	const [readerPrefs, setReaderPrefs] = useState<ReaderPreferences>(() => loadReaderPreferences());
	const [copied, setCopied] = useState(false);
	const [sourcesExpanded, setSourcesExpanded] = useState(false);
	const copyTimerRef = useRef<number | null>(null);

	const current = digests.find((d) => d.digest_date === selectedDate) || digests[0] || null;

	// Sync reader preferences if changed in another tab or reader view
	useEffect(() => {
		const refreshPrefs = () => setReaderPrefs(loadReaderPreferences());
		window.addEventListener("storage", refreshPrefs);
		window.addEventListener("focus", refreshPrefs);
		return () => {
			window.removeEventListener("storage", refreshPrefs);
			window.removeEventListener("focus", refreshPrefs);
		};
	}, []);

	// Reset copy state and collapse sources panel when switching digest dates
	useEffect(() => {
		setCopied(false);
		setSourcesExpanded(false);
	}, [current?.id]);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) {
				window.clearTimeout(copyTimerRef.current);
			}
		};
	}, []);

	const renderedHtml = useMemo(() => {
		if (!current?.content_md) return "";
		return renderMarkdownToHtml(current.content_md);
	}, [current?.content_md]);

	const handleCopyMarkdown = async () => {
		if (!current) return;
		const fullMarkdown = current.title && !current.content_md.trimStart().startsWith("# ")
			? `# ${current.title}\n\n${current.content_md}`
			: current.content_md;
		const ok = await copyTextToClipboard(fullMarkdown);
		if (!ok) return;
		setCopied(true);
		if (copyTimerRef.current !== null) {
			window.clearTimeout(copyTimerRef.current);
		}
		copyTimerRef.current = window.setTimeout(() => {
			setCopied(false);
			copyTimerRef.current = null;
		}, 1800);
	};

	const paperTheme = readerPrefs.paperTheme ?? "auto";
	const isCustomPaper = paperTheme !== "auto";
	const isLightPaper = paperTheme === "light" || paperTheme === "sepia";
	const lineHeight = readerPrefs.lineHeight ?? "normal";
	const paperSurfaceClass = isCustomPaper ? `reader-paper-${paperTheme}` : "bg-white dark:bg-stone-950";
	const maxWidthClass = readerPrefs.width === "wide" ? "max-w-[820px]" : "max-w-[680px]";
	const proseClasses = [
		"article-prose",
		`reader-size-${readerPrefs.fontSize}`,
		readerPrefs.fontFamily === "serif" ? "reader-font-serif" : "",
		`prose-lh-${lineHeight}`,
	]
		.filter(Boolean)
		.join(" ");

	const titleFontClass = readerPrefs.fontFamily === "serif" ? "font-serif" : "";
	const sourceArticleIds = current?.article_ids ?? [];
	const showSourceStrip = Boolean(onOpenArticle && sourceArticleIds.length > 0);

	return (
		<div className="flex flex-1 flex-col overflow-hidden bg-white dark:bg-stone-950">
			{/* Top Header Bar (fixed 56px datum height) */}
			<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/85 backdrop-blur-md dark:border-stone-800/80 dark:bg-stone-950/85">
				<div className="flex h-14 items-center justify-between gap-3 px-4 sm:px-5">
					<div className="flex min-w-0 items-center gap-2.5">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<Newspaper className="h-4.5 w-4.5 shrink-0 text-orange-500" />
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							AI 每日简报
						</h2>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<button
							type="button"
							onClick={onGenerate}
							disabled={isGenerating}
							className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97] disabled:opacity-50"
						>
							{isGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
							<span>{isGenerating ? "生成中…" : "生成今日简报"}</span>
						</button>
					</div>
				</div>
			</header>

			{/* Mobile Horizontal Date Switcher */}
			{digests.length > 0 && (
				<div className="no-scrollbar flex shrink-0 items-center gap-2 overflow-x-auto border-b border-stone-200/70 bg-stone-50/80 px-3 py-2.5 sm:hidden dark:border-stone-800/80 dark:bg-stone-900/30">
					{digests.map((d) => {
						const active = current?.digest_date === d.digest_date;
						return (
							<button
								key={d.id}
								type="button"
								onClick={() => setSelectedDate(d.digest_date)}
								className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium tabular-nums transition active:scale-[0.97] ${
									active
										? "bg-orange-500 text-white shadow-2xs"
										: "border border-stone-200/80 bg-white text-stone-600 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300"
								}`}
							>
								{d.digest_date} ({d.article_count})
							</button>
						);
					})}
				</div>
			)}

			<div className="flex flex-1 overflow-hidden">
				{/* Date List */}
				<aside className="hidden w-60 shrink-0 overflow-y-auto border-r border-stone-200/80 bg-stone-50/90 p-2.5 sm:block dark:border-stone-800/80 dark:bg-stone-900/30">
					{isLoading ? (
						<div className="space-y-2">
							{Array.from({ length: 4 }).map((_, i) => (
								<div
									key={i}
									className="animate-pulse space-y-2 rounded-xl border border-stone-200/60 bg-white/80 p-3 dark:border-stone-800/60 dark:bg-stone-900/40"
								>
									<div className="h-3.5 w-2/3 rounded bg-stone-200/90 dark:bg-stone-800" />
									<div className="h-3 w-1/2 rounded bg-stone-100 dark:bg-stone-800/60" />
								</div>
							))}
						</div>
					) : digests.length === 0 ? (
						<p className="px-3 py-4 text-xs leading-relaxed text-stone-400">
							还没有生成过简报，点击右上角立即生成。
						</p>
					) : (
						<div className="space-y-2">
							{digests.map((d) => {
								const active = current?.digest_date === d.digest_date;
								return (
									<button
										key={d.id}
										type="button"
										onClick={() => setSelectedDate(d.digest_date)}
										className={`block w-full rounded-xl border px-3.5 py-3 text-left transition-colors active:scale-[0.99] ${
											active
												? "border-orange-200/90 bg-orange-50/90 shadow-2xs dark:border-orange-500/35 dark:bg-orange-950/35"
												: "border-stone-200/60 bg-white/90 hover:border-stone-300/80 hover:bg-white dark:border-stone-800/70 dark:bg-stone-900/50 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/90"
										}`}
									>
										<div className="flex items-center justify-between gap-2">
											<span
												className={`text-[13px] font-semibold tabular-nums ${
													active ? "text-orange-700 dark:text-orange-300" : "text-stone-800 dark:text-stone-200"
												}`}
											>
												{d.digest_date}
											</span>
											<span className="rounded-full bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-500 tabular-nums dark:bg-stone-800 dark:text-stone-400">
												{d.article_count} 篇
											</span>
										</div>
										{d.title && d.title !== d.digest_date && (
											<div className="mt-1 truncate text-[11px] text-stone-500 dark:text-stone-400">{d.title}</div>
										)}
									</button>
								);
							})}
						</div>
					)}
				</aside>

				{/* Digest Content (honors user reader preferences: paper theme, font family, font size, width, line height) */}
				<div
					className={`safe-bottom flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10 ${paperSurfaceClass}`}
					style={isCustomPaper ? { backgroundColor: "var(--reader-bg)", color: "var(--reader-fg)" } : undefined}
				>
					{isGenerating ? (
						<DigestGeneratingSkeleton maxWidthClass={maxWidthClass} isCustomPaper={isCustomPaper} />
					) : isLoading && !current ? (
						<div className={`mx-auto w-full ${maxWidthClass} animate-pulse space-y-5 pb-20`}>
							<div
								className={`h-7 w-2/3 rounded-lg ${isCustomPaper ? "bg-[var(--reader-border)]" : "bg-stone-200/90 dark:bg-stone-800"}`}
							/>
							<div
								className={`h-4 w-1/3 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
							/>
							<div className="space-y-2.5 pt-4">
								<div
									className={`h-3.5 w-full rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
								<div
									className={`h-3.5 w-11/12 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
								<div
									className={`h-3.5 w-4/5 rounded ${isCustomPaper ? "bg-[var(--reader-surface)]" : "bg-stone-100 dark:bg-stone-800/70"}`}
								/>
							</div>
						</div>
					) : current ? (
						<article className={`mx-auto w-full ${maxWidthClass} pb-20 transition-[max-width] duration-200`}>
							{/* Editorial Header: Title, Date Meta & Copy Markdown Action */}
							<div
								className={`mb-7 border-b pb-5 ${isCustomPaper ? "" : "border-stone-200/75 dark:border-stone-800/80"}`}
								style={isCustomPaper ? { borderColor: "var(--reader-border)" } : undefined}
							>
								<div className="flex flex-wrap items-start justify-between gap-3">
									<div className="min-w-0 flex-1">
										<div
											className={`mb-2 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
												isCustomPaper
													? "border"
													: "bg-orange-50 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300"
											}`}
											style={
												isCustomPaper
													? {
															backgroundColor: "var(--reader-surface)",
															borderColor: "var(--reader-border)",
															color: "var(--reader-accent)",
														}
													: undefined
											}
										>
											<Calendar className="h-3 w-3" />
											<span>{current.digest_date}</span>
										</div>
										<h1
											className={`text-xl font-bold tracking-tight sm:text-2xl ${titleFontClass} ${
												isCustomPaper ? "" : "text-stone-900 dark:text-stone-100"
											}`}
											style={isCustomPaper ? { color: "var(--reader-heading)" } : undefined}
										>
											{current.title || `${current.digest_date} 每日简报`}
										</h1>
									</div>

									<button
										type="button"
										onClick={handleCopyMarkdown}
										style={
											isCustomPaper && !copied
												? {
														backgroundColor: "var(--reader-surface)",
														borderColor: "var(--reader-border)",
														color: "var(--reader-fg)",
													}
												: undefined
										}
										className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition active:scale-[0.97] ${
											copied
												? isCustomPaper
													? isLightPaper
														? "border-emerald-300 bg-emerald-50 text-emerald-800"
														: "border-emerald-500/35 bg-emerald-950/50 text-emerald-300"
													: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/35 dark:bg-emerald-950/40 dark:text-emerald-300"
												: isCustomPaper
													? "hover:opacity-85"
													: "border-stone-200/90 bg-white/80 text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:border-stone-800 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
										}`}
									>
										{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
										<span>{copied ? "已复制 Markdown" : "复制 Markdown"}</span>
									</button>
								</div>

								<div
									className={`mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums ${
										isCustomPaper ? "" : "text-stone-500 dark:text-stone-400"
									}`}
									style={isCustomPaper ? { color: "var(--reader-muted)" } : undefined}
								>
									<span>生成时间：{new Date(current.created_at * 1000).toLocaleString("zh-CN")}</span>
									<span aria-hidden="true">·</span>
									<span className="inline-flex items-center gap-1">
										<FileText className="h-3.5 w-3.5 opacity-75" />
										收录 {current.article_count} 篇高分精选
									</span>
								</div>
							</div>

							{/* Markdown Prose Body */}
							<div
								className={proseClasses}
								dangerouslySetInnerHTML={{ __html: renderedHtml }}
							/>

							{/* Collapsible Source Articles Strip for In-App Deep Reading */}
							{showSourceStrip && (
								<section
									className={`mt-10 overflow-hidden rounded-2xl border ${
										isCustomPaper
											? ""
											: "border-stone-200/80 bg-stone-50/70 dark:border-stone-800/80 dark:bg-stone-900/40"
									}`}
									style={
										isCustomPaper
											? {
													backgroundColor: "var(--reader-surface)",
													borderColor: "var(--reader-border)",
												}
											: undefined
									}
								>
									<button
										type="button"
										onClick={() => setSourcesExpanded((v) => !v)}
										aria-expanded={sourcesExpanded}
										className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:scale-[0.995] ${
											isCustomPaper
												? "hover:opacity-85"
												: "hover:bg-stone-100/70 dark:hover:bg-stone-800/40"
										}`}
									>
										<div
											className={`flex items-center gap-2 text-xs font-semibold ${
												isCustomPaper ? "" : "text-stone-700 dark:text-stone-200"
											}`}
											style={isCustomPaper ? { color: "var(--reader-heading)" } : undefined}
										>
											<BookOpen
												className={`h-4 w-4 ${isCustomPaper ? "" : "text-orange-500"}`}
												style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
											/>
											<span>本期收录原文入口</span>
											<span
												className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
													isCustomPaper
														? ""
														: "bg-stone-200/80 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
												}`}
												style={
													isCustomPaper
														? {
																backgroundColor: "var(--reader-code-bg)",
																color: "var(--reader-fg)",
															}
														: undefined
												}
											>
												{sourceArticleIds.length} 篇
											</span>
										</div>
										<ChevronDown
											className={`h-4 w-4 transition-transform duration-150 ${
												isCustomPaper ? "" : "text-stone-400"
											} ${sourcesExpanded ? "rotate-180" : ""}`}
											style={isCustomPaper ? { color: "var(--reader-muted)" } : undefined}
										/>
									</button>

									{sourcesExpanded && (
										<div
											className={`border-t px-4 py-3 ${
												isCustomPaper ? "" : "border-stone-200/70 dark:border-stone-800/70"
											}`}
											style={isCustomPaper ? { borderColor: "var(--reader-border)" } : undefined}
										>
											<p
												className={`mb-2.5 text-[11px] ${
													isCustomPaper ? "" : "text-stone-500 dark:text-stone-400"
												}`}
												style={isCustomPaper ? { color: "var(--reader-muted)" } : undefined}
											>
												点击任意条目即可在站内阅读器打开原文精读：
											</p>
											<div className="flex flex-wrap gap-2">
												{sourceArticleIds.map((articleId, index) => (
													<button
														key={articleId}
														type="button"
														onClick={() => onOpenArticle?.(articleId)}
														style={
															isCustomPaper
																? {
																		backgroundColor: "var(--reader-bg)",
																		borderColor: "var(--reader-border)",
																		color: "var(--reader-fg)",
																	}
																: undefined
														}
														className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium shadow-2xs transition active:scale-[0.97] ${
															isCustomPaper
																? "hover:opacity-85"
																: "border-stone-200/90 bg-white text-stone-700 hover:border-orange-300 hover:bg-orange-50/60 hover:text-orange-700 dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-200 dark:hover:border-orange-500/40 dark:hover:bg-orange-950/30 dark:hover:text-orange-300"
														}`}
													>
														<BookOpen
															className={`h-3 w-3 ${isCustomPaper ? "" : "text-orange-500"}`}
															style={isCustomPaper ? { color: "var(--reader-accent)" } : undefined}
														/>
														<span className="tabular-nums">精选文章 #{index + 1}</span>
													</button>
												))}
											</div>
										</div>
									)}
								</section>
							)}
						</article>
					) : (
						<div
							className={`flex h-full flex-col items-center justify-center px-6 text-center ${
								isCustomPaper ? "" : "text-stone-400"
							}`}
							style={isCustomPaper ? { color: "var(--reader-muted)" } : undefined}
						>
							<Sparkles className="mb-3.5 h-10 w-10 opacity-30" />
							<p
								className={`text-sm font-medium ${isCustomPaper ? "" : "text-stone-500 dark:text-stone-400"}`}
								style={isCustomPaper ? { color: "var(--reader-fg)" } : undefined}
							>
								每天早上自动汇总过去 24 小时的高分精选
							</p>
							<p className="mt-1.5 text-xs leading-relaxed">你也可以点击右上角「生成今日简报」随时体验</p>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
