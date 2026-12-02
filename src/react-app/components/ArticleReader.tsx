import {
	ArrowLeft,
	BookOpen,
	ChevronLeft,
	ChevronRight,
	Circle,
	CircleCheck,
	ExternalLink,
	FileText,
	Globe,
	Languages,
	Loader2,
	Mail,
	Sparkles,
	Star,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ArticleDetail, TranslationSegment } from "../../shared/types";
import { api } from "../lib/api";

interface ArticleReaderProps {
	article: ArticleDetail | null;
	isLoading: boolean;
	error?: string | null;
	onBack?: () => void;
	hasPrev?: boolean;
	hasNext?: boolean;
	onPrev?: () => void;
	onNext?: () => void;
	onToggleRead: (article: ArticleDetail) => void;
	onToggleStar: (article: ArticleDetail) => void;
	onArticleUpdated: () => void;
	onNotify: (msg: string, tone?: "info" | "error") => void;
}

export function ArticleReader({
	article,
	isLoading,
	error,
	onBack,
	hasPrev,
	hasNext,
	onPrev,
	onNext,
	onToggleRead,
	onToggleStar,
	onArticleUpdated,
	onNotify,
}: ArticleReaderProps) {
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const [mode, setMode] = useState<"original" | "bilingual">("original");
	const [isFetchingFulltext, setIsFetchingFulltext] = useState(false);
	const [isSummarizing, setIsSummarizing] = useState(false);
	const [isTranslating, setIsTranslating] = useState(false);
	const [streamSegments, setStreamSegments] = useState<TranslationSegment[]>([]);
	const [translateProgress, setTranslateProgress] = useState<{ current: number; total: number } | null>(null);

	useEffect(() => {
		setMode("original");
		setStreamSegments([]);
		setTranslateProgress(null);
		setIsTranslating(false);
		scrollContainerRef.current?.scrollTo({ top: 0 });
	}, [article?.id]);

	if (isLoading) {
		return (
			<main className="flex flex-1 flex-col bg-white dark:bg-stone-950">
				<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/95 backdrop-blur-sm md:hidden dark:border-stone-800/80 dark:bg-stone-950/95">
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-stone-500 dark:text-stone-400">正在加载文章…</span>
					</div>
				</header>
				<div className="hidden h-14 shrink-0 border-b border-stone-200/80 md:block dark:border-stone-800/80" />
				<div className="flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10">
					<div className="mx-auto w-full max-w-[680px] animate-pulse space-y-5">
						<div className="h-3.5 w-1/3 rounded bg-stone-200/80 dark:bg-stone-800" />
						<div className="h-8 w-4/5 rounded bg-stone-200/90 dark:bg-stone-800" />
						<div className="h-28 w-full rounded-2xl bg-stone-100 dark:bg-stone-900" />
						<div className="space-y-3 pt-4">
							<div className="h-4 w-full rounded bg-stone-200/80 dark:bg-stone-800" />
							<div className="h-4 w-11/12 rounded bg-stone-200/80 dark:bg-stone-800" />
							<div className="h-4 w-4/5 rounded bg-stone-200/80 dark:bg-stone-800" />
						</div>
					</div>
				</div>
			</main>
		);
	}

	if (!article && error) {
		return (
			<main className="flex flex-1 flex-col bg-white dark:bg-stone-950">
				<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/95 backdrop-blur-sm md:hidden dark:border-stone-800/80 dark:bg-stone-950/95">
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-stone-600 dark:text-stone-300">返回文章列表</span>
					</div>
				</header>
				<div className="hidden h-14 shrink-0 border-b border-stone-200/80 md:block dark:border-stone-800/80" />
				<div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
					<BookOpen className="mb-3.5 h-10 w-10 text-stone-300 dark:text-stone-700" />
					<p className="text-sm font-medium text-stone-600 dark:text-stone-300">{error}</p>
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-xl bg-stone-900 px-4 text-xs font-semibold text-white transition hover:bg-stone-800 dark:bg-orange-500 dark:hover:bg-orange-600"
						>
							<ArrowLeft className="h-3.5 w-3.5" />
							<span>返回文章列表</span>
						</button>
					)}
				</div>
			</main>
		);
	}

	if (!article) {
		return (
			<main className="hidden flex-1 flex-col bg-white md:flex dark:bg-stone-950">
				<div className="h-14 shrink-0 border-b border-stone-200/80 dark:border-stone-800/80" />
				<div className="flex flex-1 flex-col items-center justify-center px-8 text-center text-stone-400">
					<BookOpen className="mb-3.5 h-10 w-10 opacity-30" />
					<p className="text-sm font-medium text-stone-500 dark:text-stone-400">选择一篇文章开始阅读</p>
					<div className="mt-5 flex flex-wrap justify-center gap-x-4 gap-y-2 text-[11px] text-stone-400">
						<span className="inline-flex items-center gap-1.5">
							<kbd className="rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-400">
								j / k
							</kbd>
							<span>上下篇</span>
						</span>
						<span className="inline-flex items-center gap-1.5">
							<kbd className="rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-400">
								m
							</kbd>
							<span>已读</span>
						</span>
						<span className="inline-flex items-center gap-1.5">
							<kbd className="rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-400">
								s
							</kbd>
							<span>星标</span>
						</span>
						<span className="inline-flex items-center gap-1.5">
							<kbd className="rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-400">
								o
							</kbd>
							<span>打开原文</span>
						</span>
					</div>
				</div>
			</main>
		);
	}

	const handleFulltext = async (preferBrowser = false) => {
		setIsFetchingFulltext(true);
		try {
			const { result } = await api.fetchFulltext(article.id, preferBrowser);
			if (result.updated) {
				onNotify(result.status === "browser" ? "已通过 Browser Run 抓取渲染全文" : "全文抓取成功");
				onArticleUpdated();
			} else {
				onNotify("未能提取到更完整的正文（可尝试 Browser Run 模式）", "error");
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "全文抓取失败", "error");
		} finally {
			setIsFetchingFulltext(false);
		}
	};

	const handleSummarize = async () => {
		setIsSummarizing(true);
		try {
			await api.summarizeArticle(article.id);
			onNotify("AI 摘要与评分已更新");
			onArticleUpdated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "AI 摘要失败（请检查 Workers AI 或外部密钥）", "error");
		} finally {
			setIsSummarizing(false);
		}
	};

	const handleTranslate = async (force = false) => {
		if (!force && article.translation && article.translation.segments.length > 0) {
			setMode(mode === "bilingual" ? "original" : "bilingual");
			return;
		}
		setMode("bilingual");
		setIsTranslating(true);
		setStreamSegments([]);
		setTranslateProgress({ current: 0, total: 1 });

		try {
			const result = await api.streamTranslateArticle(article.id, {
				force,
				onSegment: (segment, index, total) => {
					setStreamSegments((prev) => [...prev, segment]);
					setTranslateProgress({ current: index + 1, total });
				},
			});
			setStreamSegments(result.segments);
			onNotify("双语翻译完成并已缓存至 R2");
			onArticleUpdated();
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "双语翻译失败", "error");
			setMode("original");
		} finally {
			setIsTranslating(false);
			setTranslateProgress(null);
		}
	};

	const bilingualSegments = streamSegments.length > 0 ? streamSegments : article.translation?.segments || [];

	return (
		<main className="flex h-full flex-1 flex-col overflow-hidden bg-white dark:bg-stone-950">
			{/* Mobile Compact Top Bar (fixed 56px datum height) */}
			<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/95 backdrop-blur-sm md:hidden dark:border-stone-800/80 dark:bg-stone-950/95">
				<div className="flex h-14 items-center justify-between gap-2 px-3">
					<div className="flex min-w-0 items-center gap-1.5">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-semibold text-stone-800 dark:text-stone-200">
							{article.feed_title}
						</span>
					</div>
					<div className="flex shrink-0 items-center gap-0.5">
						<button
							type="button"
							onClick={onPrev}
							disabled={!hasPrev}
							aria-label="上一篇"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 disabled:opacity-30 dark:text-stone-300 dark:active:bg-stone-800"
						>
							<ChevronLeft className="h-5 w-5" />
						</button>
						<button
							type="button"
							onClick={onNext}
							disabled={!hasNext}
							aria-label="下一篇"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 disabled:opacity-30 dark:text-stone-300 dark:active:bg-stone-800"
						>
							<ChevronRight className="h-5 w-5" />
						</button>
						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								aria-label="打开原文"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						)}
					</div>
				</div>
			</header>

			{/* Desktop Unified Single-Row Action Bar (fixed 56px datum height) */}
			<header className="hidden shrink-0 border-b border-stone-200/80 bg-white/90 backdrop-blur-sm md:block dark:border-stone-800/80 dark:bg-stone-950/90">
				<div className="flex h-14 items-center justify-between gap-3 px-5">
					<div className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={() => onToggleRead(article)}
							title={article.is_read ? "标为未读 (m)" : "标为已读 (m)"}
							className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
						>
							{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
							<span className="hidden lg:inline">{article.is_read ? "已读" : "未读"}</span>
						</button>
						<button
							type="button"
							onClick={() => onToggleStar(article)}
							title="星标收藏 (s)"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition ${
								article.is_starred
									? "bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:bg-amber-500/15 dark:text-amber-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
							<span className="hidden lg:inline">{article.is_starred ? "已收藏" : "收藏"}</span>
						</button>
					</div>

					<div className="flex shrink-0 items-center gap-1">
						{article.url && (
							<>
								<button
									type="button"
									onClick={() => handleFulltext(false)}
									disabled={isFetchingFulltext}
									title="轻量抓取原文正文"
									className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								>
									{isFetchingFulltext ? (
										<Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />
									) : (
										<FileText className="h-3.5 w-3.5" />
									)}
									<span className="hidden lg:inline">抓全文</span>
								</button>
								<button
									type="button"
									onClick={() => handleFulltext(true)}
									disabled={isFetchingFulltext}
									title="使用 Cloudflare Browser Run 渲染抓取（适合 SPA / 动态网页）"
									className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								>
									<Globe className="h-3.5 w-3.5" />
									<span className="hidden xl:inline">Browser</span>
								</button>
								<span className="mx-1 h-4 w-px bg-stone-200 dark:bg-stone-800" />
							</>
						)}

						<button
							type="button"
							onClick={handleSummarize}
							disabled={isSummarizing}
							title="生成 / 刷新 AI 摘要与推荐评分"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition disabled:opacity-50 ${
								isSummarizing
									? "bg-orange-500/12 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							{isSummarizing ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />
							) : (
								<Sparkles className="h-3.5 w-3.5 text-orange-500" />
							)}
							<span className="hidden lg:inline">AI 摘要</span>
						</button>

						<button
							type="button"
							onClick={() => handleTranslate(false)}
							disabled={isTranslating}
							title="按需流式双语对照翻译并缓存至 R2"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition disabled:opacity-50 ${
								mode === "bilingual"
									? "bg-sky-500/12 text-sky-700 ring-1 ring-sky-500/25 ring-inset dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/30"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							{isTranslating ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
							) : (
								<Languages className={`h-3.5 w-3.5 ${mode === "bilingual" ? "" : "text-sky-500"}`} />
							)}
							<span className="hidden lg:inline">{mode === "bilingual" ? "返回原文" : "双语翻译"}</span>
						</button>

						{article.url && (
							<>
								<span className="mx-1 h-4 w-px bg-stone-200 dark:bg-stone-800" />
								<a
									href={article.url}
									target="_blank"
									rel="noopener noreferrer"
									title="在新标签页打开原文 (o)"
									className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								>
									<ExternalLink className="h-4 w-4" />
								</a>
							</>
						)}
					</div>
				</div>
			</header>

			{/* Scrollable Editorial Article Content (680px optimal reading measure) */}
			<div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10">
				<article className="mx-auto w-full max-w-[680px] pb-24">
					{/* Title & Meta */}
					<div className="mb-8">
						<div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
							{article.feed_type === "newsletter" && (
								<span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
									<Mail className="h-3 w-3" /> Newsletter
								</span>
							)}
							<span className="font-semibold text-stone-700 dark:text-stone-300">{article.feed_title}</span>
							{article.author && <span>· {article.author}</span>}
							<span className="tabular-nums">· {new Date(article.published_at * 1000).toLocaleString("zh-CN")}</span>
							{article.fulltext_status !== "rss" && (
								<span className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-stone-500 dark:bg-stone-800 dark:text-stone-400">
									{article.fulltext_status}
								</span>
							)}
						</div>

						<h1 className="text-2xl leading-[1.32] font-bold tracking-tight text-stone-900 sm:text-[30px] dark:text-stone-50">
							{article.url ? (
								<a
									href={article.url}
									target="_blank"
									rel="noopener noreferrer"
									className="transition hover:text-orange-600 dark:hover:text-orange-400"
								>
									{article.title_zh || article.title}
								</a>
							) : (
								article.title_zh || article.title
							)}
						</h1>

						{article.title_zh && article.title_zh !== article.title && (
							<p className="mt-2 text-[15px] leading-relaxed text-stone-500 dark:text-stone-400">{article.title}</p>
						)}
					</div>

					{/* AI Insight Card */}
					{(article.ai_tldr || article.ai_status === "processing" || article.ai_status === "failed") && (
						<div className="mb-8 rounded-2xl border border-orange-200/70 bg-orange-50/55 p-5 dark:border-orange-500/20 dark:bg-orange-950/20">
							<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2 text-xs font-semibold text-orange-700 dark:text-orange-300">
									<Sparkles className="h-4 w-4 shrink-0" />
									<span>AI 核心解读</span>
									{article.ai_score !== null && (
										<span className="rounded-full bg-orange-500 px-2 py-0.5 text-[11px] font-medium tabular-nums text-white">
											推荐度 {article.ai_score}/5
										</span>
									)}
								</div>
								{article.ai_tags.length > 0 && (
									<div className="flex flex-wrap gap-1.5">
										{article.ai_tags.map((tag) => (
											<span
												key={tag}
												className="rounded-md bg-white/85 px-2 py-0.5 text-[11px] text-stone-600 dark:bg-stone-800/90 dark:text-stone-300"
											>
												#{tag}
											</span>
										))}
									</div>
								)}
							</div>

							{article.ai_tldr ? (
								<>
									<p className="text-[15px] leading-[1.7] font-medium text-stone-800 dark:text-stone-100">
										{article.ai_tldr}
									</p>
									{article.ai_points.length > 0 && (
										<ul className="mt-3.5 space-y-2 border-t border-orange-200/60 pt-3.5 text-[13.5px] leading-[1.65] text-stone-700 dark:border-orange-500/20 dark:text-stone-300">
											{article.ai_points.map((pt, i) => (
												<li key={i} className="flex gap-2.5">
													<span className="mt-0.5 shrink-0 font-bold text-orange-500">•</span>
													<span>{pt}</span>
												</li>
											))}
										</ul>
									)}
								</>
							) : article.ai_status === "failed" ? (
								<p className="text-xs text-red-600 dark:text-red-400">AI 摘要失败：{article.ai_error}</p>
							) : (
								<p className="text-xs text-stone-500">正在生成 AI 摘要…</p>
							)}
						</div>
					)}

					{/* Reading Body: Original HTML vs Clean Editorial Bilingual View */}
					{mode === "bilingual" ? (
						<div>
							<div className="mb-6 flex items-center justify-between gap-3 rounded-xl border border-sky-200/80 bg-sky-50/60 px-4 py-2.5 text-xs text-sky-800 dark:border-sky-500/25 dark:bg-sky-950/25 dark:text-sky-200">
								<span className="tabular-nums">
									{isTranslating && translateProgress
										? `正在流式翻译段落 (${translateProgress.current} / ${translateProgress.total})…`
										: `双语对照模式（共 ${bilingualSegments.length} 段${article.translation?.model ? ` · ${article.translation.model}` : ""}）`}
								</span>
								{!isTranslating && (
									<button
										type="button"
										onClick={() => handleTranslate(true)}
										className="shrink-0 font-medium underline underline-offset-2 transition hover:text-sky-600 dark:hover:text-sky-100"
									>
										重新翻译
									</button>
								)}
							</div>

							<div className="divide-y divide-stone-100 dark:divide-stone-800/80">
								{bilingualSegments.map((seg, idx) => (
									<div key={idx} className="py-5 first:pt-1">
										<p className="text-[14.5px] leading-[1.75] text-stone-500 dark:text-stone-400">{seg.original}</p>
										<p className="mt-3 border-l-2 border-orange-300/80 pl-3.5 text-[16px] leading-[1.85] text-stone-900 dark:border-orange-500/50 dark:text-stone-100">
											{seg.translated}
										</p>
									</div>
								))}
							</div>
						</div>
					) : (
						<div className="article-prose" dangerouslySetInnerHTML={{ __html: article.content_html }} />
					)}
				</article>
			</div>

			{/* Mobile Thumb-Friendly Bottom Action Bar */}
			<footer className="safe-bottom shrink-0 border-t border-stone-200/80 bg-white/95 backdrop-blur-sm md:hidden dark:border-stone-800/80 dark:bg-stone-950/95">
				<div className="grid grid-cols-5 gap-1 px-2 py-1.5">
					<button
						type="button"
						onClick={() => onToggleRead(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
					>
						{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
						<span>{article.is_read ? "已读" : "未读"}</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleStar(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
					>
						<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
						<span>收藏</span>
					</button>
					<button
						type="button"
						onClick={() => handleFulltext(false)}
						disabled={!article.url || isFetchingFulltext}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:bg-stone-100 disabled:opacity-40 dark:text-stone-300 dark:active:bg-stone-800"
					>
						{isFetchingFulltext ? <Loader2 className="h-4 w-4 animate-spin text-orange-500" /> : <FileText className="h-4 w-4" />}
						<span>抓全文</span>
					</button>
					<button
						type="button"
						onClick={handleSummarize}
						disabled={isSummarizing}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-orange-600 transition active:bg-orange-50 disabled:opacity-40 dark:text-orange-400 dark:active:bg-stone-800"
					>
						{isSummarizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
						<span>AI 摘要</span>
					</button>
					<button
						type="button"
						onClick={() => handleTranslate(false)}
						disabled={isTranslating}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:bg-sky-50 disabled:opacity-40 dark:active:bg-stone-800 ${
							mode === "bilingual" ? "text-sky-600 dark:text-sky-400" : "text-stone-600 dark:text-stone-300"
						}`}
					>
						{isTranslating ? <Loader2 className="h-4 w-4 animate-spin text-sky-500" /> : <Languages className="h-4 w-4" />}
						<span>{mode === "bilingual" ? "原文" : "翻译"}</span>
					</button>
				</div>
			</footer>
		</main>
	);
}
