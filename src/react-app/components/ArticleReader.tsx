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
import { useEffect, useState } from "react";
import type { ArticleDetail, TranslationSegment } from "../../shared/types";
import { api } from "../lib/api";

interface ArticleReaderProps {
	article: ArticleDetail | null;
	isLoading: boolean;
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
	}, [article?.id]);

	if (isLoading) {
		return (
			<main className="flex flex-1 flex-col bg-stone-50/40 p-8 dark:bg-stone-950">
				<div className="mx-auto w-full max-w-3xl animate-pulse space-y-4">
					<div className="h-8 w-3/4 rounded bg-stone-200 dark:bg-stone-800" />
					<div className="h-4 w-1/3 rounded bg-stone-200 dark:bg-stone-800" />
					<div className="h-28 w-full rounded-xl bg-stone-200/70 dark:bg-stone-900" />
					<div className="space-y-2.5 pt-4">
						<div className="h-4 w-full rounded bg-stone-200 dark:bg-stone-800" />
						<div className="h-4 w-11/12 rounded bg-stone-200 dark:bg-stone-800" />
						<div className="h-4 w-4/5 rounded bg-stone-200 dark:bg-stone-800" />
					</div>
				</div>
			</main>
		);
	}

	if (!article) {
		return (
			<main className="hidden flex-1 flex-col items-center justify-center bg-stone-50/40 px-8 text-center text-stone-400 md:flex dark:bg-stone-950">
				<BookOpen className="mb-3 h-10 w-10 opacity-30" />
				<p className="text-sm font-medium text-stone-500 dark:text-stone-400">选择一篇文章开始阅读</p>
				<div className="mt-4 flex flex-wrap justify-center gap-2 text-[11px] text-stone-400">
					<kbd className="rounded border border-stone-200 bg-white px-1.5 py-0.5 dark:border-stone-800 dark:bg-stone-900">
						j / k
					</kbd>
					<span>上下篇</span>
					<kbd className="rounded border border-stone-200 bg-white px-1.5 py-0.5 dark:border-stone-800 dark:bg-stone-900">
						m
					</kbd>
					<span>已读</span>
					<kbd className="rounded border border-stone-200 bg-white px-1.5 py-0.5 dark:border-stone-800 dark:bg-stone-900">
						s
					</kbd>
					<span>星标</span>
					<kbd className="rounded border border-stone-200 bg-white px-1.5 py-0.5 dark:border-stone-800 dark:bg-stone-900">
						o
					</kbd>
					<span>打开原文</span>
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
		<main className="flex h-full flex-1 flex-col overflow-hidden bg-stone-50/40 dark:bg-stone-950">
			{/* Mobile Compact Top Bar (single row, never wraps) */}
			<header className="safe-top flex items-center justify-between gap-2 border-b border-stone-200 bg-white/95 px-2.5 py-2 backdrop-blur-sm md:hidden dark:border-stone-800 dark:bg-stone-950/95">
				<div className="flex min-w-0 items-center gap-1.5">
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							aria-label="返回文章列表"
							className="rounded-lg p-2 text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
						>
							<ArrowLeft className="h-5 w-5" />
						</button>
					)}
					<span className="truncate text-xs font-semibold text-stone-700 dark:text-stone-300">
						{article.feed_title}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						onClick={onPrev}
						disabled={!hasPrev}
						aria-label="上一篇"
						className="rounded-lg p-2 text-stone-600 disabled:opacity-30 dark:text-stone-300"
					>
						<ChevronLeft className="h-5 w-5" />
					</button>
					<button
						type="button"
						onClick={onNext}
						disabled={!hasNext}
						aria-label="下一篇"
						className="rounded-lg p-2 text-stone-600 disabled:opacity-30 dark:text-stone-300"
					>
						<ChevronRight className="h-5 w-5" />
					</button>
					{article.url && (
						<a
							href={article.url}
							target="_blank"
							rel="noopener noreferrer"
							aria-label="打开原文"
							className="rounded-lg p-2 text-stone-600 dark:text-stone-300"
						>
							<ExternalLink className="h-4 w-4" />
						</a>
					)}
				</div>
			</header>

			{/* Desktop Full Action Bar */}
			<header className="hidden flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white/90 px-4 py-2 backdrop-blur-sm md:flex dark:border-stone-800 dark:bg-stone-950/90">
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={() => onToggleRead(article)}
						title={article.is_read ? "标为未读 (m)" : "标为已读 (m)"}
						className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800"
					>
						{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
						<span>{article.is_read ? "已读" : "未读"}</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleStar(article)}
						title="星标收藏 (s)"
						className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800"
					>
						<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
						<span>收藏</span>
					</button>
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{article.url && (
						<>
							<button
								type="button"
								onClick={() => handleFulltext(false)}
								disabled={isFetchingFulltext}
								title="轻量抓取原文正文"
								className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 transition hover:border-stone-300 hover:bg-stone-50 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
							>
								{isFetchingFulltext ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText className="h-3.5 w-3.5" />}
								<span>抓全文</span>
							</button>
							<button
								type="button"
								onClick={() => handleFulltext(true)}
								disabled={isFetchingFulltext}
								title="使用 Cloudflare Browser Run 渲染抓取（适合 SPA / 动态网页）"
								className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-xs font-medium text-stone-600 transition hover:border-orange-300 hover:text-orange-600 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
							>
								<Globe className="h-3.5 w-3.5" />
								<span>Browser</span>
							</button>
						</>
					)}

					<button
						type="button"
						onClick={handleSummarize}
						disabled={isSummarizing}
						title="生成 / 刷新 AI 摘要与推荐评分"
						className="flex items-center gap-1 rounded-lg border border-orange-200 bg-orange-50/70 px-2.5 py-1.5 text-xs font-medium text-orange-700 transition hover:bg-orange-100 disabled:opacity-50 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300"
					>
						{isSummarizing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
						<span>AI 摘要</span>
					</button>

					<button
						type="button"
						onClick={() => handleTranslate(false)}
						disabled={isTranslating}
						title="按需流式双语对照翻译并缓存至 R2"
						className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
							mode === "bilingual"
								? "border-sky-500 bg-sky-500 text-white"
								: "border-sky-200 bg-sky-50/70 text-sky-700 hover:bg-sky-100 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
						}`}
					>
						{isTranslating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Languages className="h-3.5 w-3.5" />}
						<span>{mode === "bilingual" ? "返回原文" : "双语翻译"}</span>
					</button>

					{article.url && (
						<a
							href={article.url}
							target="_blank"
							rel="noopener noreferrer"
							title="在新标签页打开原文 (o)"
							className="rounded-lg p-1.5 text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<ExternalLink className="h-4 w-4" />
						</a>
					)}
				</div>
			</header>

			{/* Scrollable Editorial Article Content */}
			<div className="flex-1 overflow-y-auto px-4 py-5 sm:px-10 sm:py-7">
				<article className="mx-auto max-w-3xl pb-20">
					{/* Title & Meta */}
					<div className="mb-6">
						<div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-stone-500 dark:text-stone-400">
							{article.feed_type === "newsletter" && (
								<span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
									<Mail className="h-3 w-3" /> Newsletter
								</span>
							)}
							<span className="font-semibold text-stone-700 dark:text-stone-300">{article.feed_title}</span>
							{article.author && <span>· {article.author}</span>}
							<span>· {new Date(article.published_at * 1000).toLocaleString("zh-CN")}</span>
							{article.fulltext_status !== "rss" && (
								<span className="rounded bg-stone-200/80 px-1.5 py-0.5 text-[10px] uppercase dark:bg-stone-800">
									{article.fulltext_status}
								</span>
							)}
						</div>

						<h1 className="text-2xl leading-snug font-bold tracking-tight text-stone-900 sm:text-[28px] dark:text-stone-50">
							{article.url ? (
								<a href={article.url} target="_blank" rel="noopener noreferrer" className="hover:text-orange-600">
									{article.title_zh || article.title}
								</a>
							) : (
								article.title_zh || article.title
							)}
						</h1>

						{article.title_zh && article.title_zh !== article.title && (
							<p className="mt-1.5 text-sm text-stone-500 dark:text-stone-400">{article.title}</p>
						)}
					</div>

					{/* AI Insight Card */}
					{(article.ai_tldr || article.ai_status === "processing" || article.ai_status === "failed") && (
						<div className="mb-7 rounded-2xl border border-orange-200/80 bg-gradient-to-br from-orange-50/90 to-amber-50/40 p-4 shadow-2xs dark:border-orange-500/20 dark:from-orange-950/30 dark:to-stone-900/60">
							<div className="mb-2 flex items-center justify-between gap-2">
								<div className="flex items-center gap-2 text-xs font-semibold text-orange-700 dark:text-orange-300">
									<Sparkles className="h-4 w-4" />
									<span>AI 核心解读</span>
									{article.ai_score !== null && (
										<span className="rounded-full bg-orange-500 px-2 py-0.5 text-[11px] text-white">
											推荐度 {article.ai_score}/5
										</span>
									)}
								</div>
								{article.ai_tags.length > 0 && (
									<div className="flex flex-wrap gap-1">
										{article.ai_tags.map((tag) => (
											<span
												key={tag}
												className="rounded-md bg-white/80 px-1.5 py-0.5 text-[11px] text-stone-600 dark:bg-stone-800 dark:text-stone-300"
											>
												#{tag}
											</span>
										))}
									</div>
								)}
							</div>

							{article.ai_tldr ? (
								<>
									<p className="text-sm leading-relaxed font-medium text-stone-800 dark:text-stone-100">
										{article.ai_tldr}
									</p>
									{article.ai_points.length > 0 && (
										<ul className="mt-2.5 space-y-1.5 border-t border-orange-200/60 pt-2.5 text-xs leading-relaxed text-stone-700 dark:border-orange-500/20 dark:text-stone-300">
											{article.ai_points.map((pt, i) => (
												<li key={i} className="flex gap-2">
													<span className="font-bold text-orange-500">•</span>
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

					{/* Reading Body: Original HTML vs Bilingual Stream */}
					{mode === "bilingual" ? (
						<div className="space-y-4">
							<div className="flex items-center justify-between rounded-xl border border-sky-200 bg-sky-50/70 px-3.5 py-2 text-xs text-sky-800 dark:border-sky-500/30 dark:bg-sky-950/30 dark:text-sky-200">
								<span>
									{isTranslating && translateProgress
										? `正在流式翻译段落 (${translateProgress.current} / ${translateProgress.total})…`
										: `双语对照模式（共 ${bilingualSegments.length} 段${article.translation?.model ? ` · ${article.translation.model}` : ""}）`}
								</span>
								{!isTranslating && (
									<button
										type="button"
										onClick={() => handleTranslate(true)}
										className="font-medium underline hover:text-sky-600"
									>
										重新翻译
									</button>
								)}
							</div>

							{bilingualSegments.map((seg, idx) => (
								<div
									key={idx}
									className="rounded-xl border border-stone-200/80 bg-white p-4 shadow-2xs dark:border-stone-800 dark:bg-stone-900/70"
								>
									<p className="text-sm leading-relaxed text-stone-500 dark:text-stone-400">{seg.original}</p>
									<p className="mt-2.5 border-t border-stone-100 pt-2.5 text-[15px] leading-relaxed font-medium text-stone-900 dark:border-stone-800 dark:text-stone-100">
										{seg.translated}
									</p>
								</div>
							))}
						</div>
					) : (
						<div
							className="article-prose"
							dangerouslySetInnerHTML={{ __html: article.content_html }}
						/>
					)}
				</article>
			</div>

			{/* Mobile Thumb-Friendly Bottom Action Bar */}
			<footer className="safe-bottom grid grid-cols-5 border-t border-stone-200 bg-white/95 px-1 pt-1.5 pb-1 backdrop-blur-sm md:hidden dark:border-stone-800 dark:bg-stone-950/95">
				<button
					type="button"
					onClick={() => onToggleRead(article)}
					className="flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
				>
					{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
					<span>{article.is_read ? "已读" : "未读"}</span>
				</button>
				<button
					type="button"
					onClick={() => onToggleStar(article)}
					className="flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
				>
					<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
					<span>收藏</span>
				</button>
				<button
					type="button"
					onClick={() => handleFulltext(false)}
					disabled={!article.url || isFetchingFulltext}
					className="flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 active:bg-stone-100 disabled:opacity-40 dark:text-stone-300 dark:active:bg-stone-800"
				>
					{isFetchingFulltext ? <Loader2 className="h-4 w-4 animate-spin text-orange-500" /> : <FileText className="h-4 w-4" />}
					<span>抓全文</span>
				</button>
				<button
					type="button"
					onClick={handleSummarize}
					disabled={isSummarizing}
					className="flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium text-orange-600 active:bg-orange-50 disabled:opacity-40 dark:text-orange-400 dark:active:bg-stone-800"
				>
					{isSummarizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
					<span>AI 摘要</span>
				</button>
				<button
					type="button"
					onClick={() => handleTranslate(false)}
					disabled={isTranslating}
					className={`flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium active:bg-sky-50 disabled:opacity-40 dark:active:bg-stone-800 ${
						mode === "bilingual" ? "text-sky-600 dark:text-sky-400" : "text-stone-600 dark:text-stone-300"
					}`}
				>
					{isTranslating ? <Loader2 className="h-4 w-4 animate-spin text-sky-500" /> : <Languages className="h-4 w-4" />}
					<span>{mode === "bilingual" ? "原文" : "翻译"}</span>
				</button>
			</footer>
		</main>
	);
}
