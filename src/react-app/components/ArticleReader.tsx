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
	RefreshCw,
	Sparkles,
	Star,
	ThumbsDown,
	Type,
	X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ArticleDetail, TranslationSegment } from "../../shared/types";
import { api } from "../lib/api";
import {
	buildNormalizedArticleHtml,
	loadReaderPreferences,
	type ReaderPreferences,
	saveReaderPreferences,
	syncInPlaceTranslations,
} from "../lib/reader-dom";

type ReadingMode = "original" | "bilingual" | "translated";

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
	onToggleDislike: (article: ArticleDetail) => void;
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
	onToggleDislike,
	onArticleUpdated,
	onNotify,
}: ArticleReaderProps) {
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const proseRef = useRef<HTMLDivElement | null>(null);
	const mobileTypoMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopTypoMenuRef = useRef<HTMLDivElement | null>(null);

	const [mode, setMode] = useState<ReadingMode>("original");
	const [isFetchingFulltext, setIsFetchingFulltext] = useState(false);
	const [isRefreshingArticle, setIsRefreshingArticle] = useState(false);
	const [isSummarizing, setIsSummarizing] = useState(false);
	const [isTranslating, setIsTranslating] = useState(false);
	const [streamBlocks, setStreamBlocks] = useState<Record<string, string>>({});
	const [streamSegments, setStreamSegments] = useState<TranslationSegment[]>([]);
	const [translateProgress, setTranslateProgress] = useState<{ current: number; total: number } | null>(null);

	const [readerPrefs, setReaderPrefs] = useState<ReaderPreferences>(() => loadReaderPreferences());
	const [showTypoMenu, setShowTypoMenu] = useState(false);
	const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string } | null>(null);

	const updateReaderPrefs = (patch: Partial<ReaderPreferences>) => {
		setReaderPrefs((prev) => {
			const next = { ...prev, ...patch };
			saveReaderPreferences(next);
			return next;
		});
	};

	useEffect(() => {
		setMode("original");
		setStreamBlocks({});
		setStreamSegments([]);
		setTranslateProgress(null);
		setIsTranslating(false);
		setLightboxImage(null);
		scrollContainerRef.current?.scrollTo({ top: 0 });
	}, [article?.id]);

	// Close typography popover on outside click or Escape, and close lightbox on Escape
	useEffect(() => {
		if (!showTypoMenu && !lightboxImage) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setShowTypoMenu(false);
				setLightboxImage(null);
			}
		};
		const onPointerDown = (e: MouseEvent) => {
			const target = e.target as Node;
			if (
				showTypoMenu &&
				!mobileTypoMenuRef.current?.contains(target) &&
				!desktopTypoMenuRef.current?.contains(target)
			) {
				setShowTypoMenu(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		document.addEventListener("mousedown", onPointerDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("mousedown", onPointerDown);
		};
	}, [showTypoMenu, lightboxImage]);

	// Normalize article HTML and index deterministic data-t-id blocks (also repairs legacy R2 HTML)
	const baseNormalizedHtml = useMemo(() => {
		if (!article) return "";
		return buildNormalizedArticleHtml(article.content_html, article.title);
	}, [article?.id, article?.content_html, article?.title]);

	// Determine effective block-level translations (v2 in-place DOM) vs legacy v1 segments
	const activeTranslationBlocks = useMemo<Record<string, string>>(() => {
		if (Object.keys(streamBlocks).length > 0) return streamBlocks;
		if (article?.translation?.blocks && Object.keys(article.translation.blocks).length > 0) {
			return article.translation.blocks;
		}
		return {};
	}, [streamBlocks, article?.translation?.blocks]);

	const hasInPlaceBlocks = Object.keys(activeTranslationBlocks).length > 0;
	const legacySegments = !hasInPlaceBlocks && !isTranslating ? article?.translation?.segments || [] : [];
	const isLegacyBilingualView = mode !== "original" && !isTranslating && !hasInPlaceBlocks && legacySegments.length > 0;
	const translatedBlockCount = hasInPlaceBlocks
		? Object.keys(activeTranslationBlocks).length
		: streamSegments.length || article?.translation?.segments.length || 0;

	// Sync in-place DOM translations without replacing innerHTML or flickering loaded images
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) return;
		syncInPlaceTranslations(container, activeTranslationBlocks);
	}, [baseNormalizedHtml, activeTranslationBlocks, isLegacyBilingualView]);

	// Attach progressive DOM polish: image error fallback, tiny inline auto-detection, lightbox, and code copy buttons
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) return;

		const cleanups: Array<() => void> = [];

		// 1. Images: broken-image guard + naturalWidth tiny inline auto-detection + lightbox click
		const images = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
		for (const img of images) {
			const checkInline = () => {
				if (img.naturalWidth > 0 && img.naturalWidth <= 64 && img.naturalHeight <= 64) {
					img.dataset.inline = "true";
				}
			};
			if (img.complete) {
				if (img.naturalWidth === 0) {
					img.dataset.broken = "true";
				} else {
					checkInline();
				}
			}
			const onLoad = () => {
				delete img.dataset.broken;
				checkInline();
			};
			const onError = () => {
				img.dataset.broken = "true";
			};
			const onClick = (e: MouseEvent) => {
				if (img.dataset.inline === "true" || img.dataset.broken === "true") return;
				// If wrapped inside a link to an external page, still allow lightbox unless user holds modifier
				if (e.metaKey || e.ctrlKey || e.shiftKey) return;
				const parentLink = img.closest("a");
				if (parentLink) e.preventDefault();
				setLightboxImage({
					src: img.currentSrc || img.src,
					alt: img.alt || "",
				});
			};

			img.addEventListener("load", onLoad);
			img.addEventListener("error", onError);
			img.addEventListener("click", onClick);
			cleanups.push(() => {
				img.removeEventListener("load", onLoad);
				img.removeEventListener("error", onError);
				img.removeEventListener("click", onClick);
			});
		}

		// 2. Code blocks: subtle copy-to-clipboard button
		const pres = Array.from(container.querySelectorAll<HTMLPreElement>("pre"));
		for (const pre of pres) {
			if (pre.querySelector(":scope > .cf-rss-copy-btn")) continue;
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "cf-rss-copy-btn";
			btn.textContent = "复制";
			const onCopy = async () => {
				const codeEl = pre.querySelector("code");
				const text = (codeEl ? codeEl.textContent : pre.textContent) || "";
				try {
					await navigator.clipboard.writeText(text.trimEnd());
					btn.textContent = "已复制";
					btn.dataset.copied = "true";
					window.setTimeout(() => {
						btn.textContent = "复制";
						delete btn.dataset.copied;
					}, 1600);
				} catch {
					onNotify("复制失败，请手动选中复制", "error");
				}
			};
			btn.addEventListener("click", onCopy);
			pre.appendChild(btn);
			cleanups.push(() => {
				btn.removeEventListener("click", onCopy);
				btn.remove();
			});
		}

		return () => {
			for (const fn of cleanups) fn();
		};
	}, [baseNormalizedHtml, isLegacyBilingualView, onNotify]);

	const articleMaxWidthClass = readerPrefs.width === "wide" ? "max-w-[820px]" : "max-w-[680px]";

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
					<div className={`mx-auto w-full ${articleMaxWidthClass} animate-pulse space-y-5`}>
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
								x
							</kbd>
							<span>不感兴趣</span>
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
				setStreamBlocks({});
				setStreamSegments([]);
				setMode("original");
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

	const handleRefreshArticle = async () => {
		setIsRefreshingArticle(true);
		try {
			const { result } = await api.refreshArticle(article.id);
			if (result.updated) {
				setStreamBlocks({});
				setStreamSegments([]);
				setMode("original");
				const msg =
					result.source === "browser"
						? "当前文章已通过 Browser Run 刷新正文"
						: result.source === "fulltext"
							? "当前文章已刷新并重新抓取正文"
							: "当前文章已从 RSS 刷新";
				onNotify(msg);
				onArticleUpdated();
			} else {
				onNotify(result.message || "未能刷新当前文章", "error");
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "刷新当前文章失败", "error");
		} finally {
			setIsRefreshingArticle(false);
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
		const hasCached =
			Boolean(article.translation?.blocks && Object.keys(article.translation.blocks).length > 0) ||
			Boolean(article.translation && article.translation.segments.length > 0) ||
			hasInPlaceBlocks;

		if (!force && hasCached) {
			setMode((prev) => (prev === "original" ? "bilingual" : "original"));
			return;
		}

		setMode("bilingual");
		setIsTranslating(true);
		setStreamBlocks({});
		setStreamSegments([]);
		setTranslateProgress({ current: 0, total: 1 });

		try {
			const result = await api.streamTranslateArticle(article.id, {
				force,
				onSegment: (segment, index, total) => {
					setStreamSegments((prev) => [...prev, segment]);
					if (segment.id) {
						const segId = segment.id;
						setStreamBlocks((prev) => ({ ...prev, [segId]: segment.translated }));
					}
					setTranslateProgress({ current: index + 1, total });
				},
			});
			if (result.blocks && Object.keys(result.blocks).length > 0) {
				setStreamBlocks(result.blocks);
			}
			setStreamSegments(result.segments);
			if (result.segments.length === 0) {
				onNotify("该文章无需翻译或已是目标语言");
				setMode("original");
			} else {
				onNotify("原位双语翻译完成并已缓存至 R2");
				onArticleUpdated();
			}
		} catch (err) {
			onNotify(err instanceof Error ? err.message : "双语翻译失败", "error");
			setMode("original");
		} finally {
			setIsTranslating(false);
			setTranslateProgress(null);
		}
	};

	const typographyPopover = showTypoMenu && (
		<div className="absolute top-full right-0 z-30 mt-2 w-60 rounded-2xl border border-stone-200/90 bg-white p-3.5 shadow-xl dark:border-stone-800 dark:bg-stone-900">
			<div className="space-y-3 text-xs">
				<div>
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字号</div>
					<div className="grid grid-cols-3 gap-1 rounded-lg bg-stone-100 p-0.5 dark:bg-stone-800">
						{(
							[
								["sm", "小"],
								["md", "中"],
								["lg", "大"],
							] as const
						).map(([val, label]) => (
							<button
								key={val}
								type="button"
								onClick={() => updateReaderPrefs({ fontSize: val })}
								className={`rounded-md py-1.5 font-medium transition ${
									readerPrefs.fontSize === val
										? "bg-white text-stone-900 shadow-xs dark:bg-stone-700 dark:text-stone-50"
										: "text-stone-600 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
								}`}
							>
								{label}
							</button>
						))}
					</div>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字体</div>
					<div className="grid grid-cols-2 gap-1 rounded-lg bg-stone-100 p-0.5 dark:bg-stone-800">
						{(
							[
								["sans", "无衬线"],
								["serif", "衬线体"],
							] as const
						).map(([val, label]) => (
							<button
								key={val}
								type="button"
								onClick={() => updateReaderPrefs({ fontFamily: val })}
								className={`rounded-md py-1.5 font-medium transition ${
									readerPrefs.fontFamily === val
										? "bg-white text-stone-900 shadow-xs dark:bg-stone-700 dark:text-stone-50"
										: "text-stone-600 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
								}`}
							>
								{label}
							</button>
						))}
					</div>
				</div>

				<div className="hidden md:block">
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">阅读宽度</div>
					<div className="grid grid-cols-2 gap-1 rounded-lg bg-stone-100 p-0.5 dark:bg-stone-800">
						{(
							[
								["normal", "适中"],
								["wide", "宽屏"],
							] as const
						).map(([val, label]) => (
							<button
								key={val}
								type="button"
								onClick={() => updateReaderPrefs({ width: val })}
								className={`rounded-md py-1.5 font-medium transition ${
									readerPrefs.width === val
										? "bg-white text-stone-900 shadow-xs dark:bg-stone-700 dark:text-stone-50"
										: "text-stone-600 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-200"
								}`}
							>
								{label}
							</button>
						))}
					</div>
				</div>
			</div>
		</div>
	);

	const proseClasses = [
		"article-prose",
		`reader-size-${readerPrefs.fontSize}`,
		readerPrefs.fontFamily === "serif" ? "reader-font-serif" : "",
		`article-mode-${mode}`,
	]
		.filter(Boolean)
		.join(" ");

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
						{(article.feed_type === "rss" || article.url) && (
							<button
								type="button"
								onClick={handleRefreshArticle}
								disabled={isRefreshingArticle || isFetchingFulltext}
								aria-label="刷新当前文章"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 disabled:opacity-40 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<RefreshCw className={`h-4 w-4 ${isRefreshingArticle ? "animate-spin text-orange-500" : ""}`} />
							</button>
						)}
						<div className="relative" ref={mobileTypoMenuRef}>
							<button
								type="button"
								onClick={() => setShowTypoMenu((v) => !v)}
								aria-label="排版设置"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<Type className="h-4 w-4" />
							</button>
							{typographyPopover}
						</div>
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
						<button
							type="button"
							onClick={() => onToggleDislike(article)}
							title={article.is_disliked ? "取消不感兴趣 (x)" : "不感兴趣，用于优化个人画像 (x)"}
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition ${
								article.is_disliked
									? "bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:bg-rose-500/15 dark:text-rose-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							<ThumbsDown className={`h-4 w-4 ${article.is_disliked ? "fill-rose-500 text-rose-500" : ""}`} />
							<span className="hidden lg:inline">{article.is_disliked ? "已踩" : "不感兴趣"}</span>
						</button>
					</div>

					<div className="flex shrink-0 items-center gap-1">
						{(article.feed_type === "rss" || article.url) && (
							<>
								<button
									type="button"
									onClick={handleRefreshArticle}
									disabled={isRefreshingArticle || isFetchingFulltext}
									title="刷新当前文章（仅重新拉取本篇 RSS / 按订阅策略刷新正文）"
									className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								>
									<RefreshCw className={`h-3.5 w-3.5 ${isRefreshingArticle ? "animate-spin text-orange-500" : ""}`} />
									<span className="hidden lg:inline">刷新</span>
								</button>
								{article.url && (
									<>
										<button
											type="button"
											onClick={() => handleFulltext(false)}
											disabled={isFetchingFulltext || isRefreshingArticle}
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
											disabled={isFetchingFulltext || isRefreshingArticle}
											title="使用 Cloudflare Browser Run 渲染抓取（适合 SPA / 动态网页）"
											className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
										>
											<Globe className="h-3.5 w-3.5" />
											<span className="hidden xl:inline">Browser</span>
										</button>
									</>
								)}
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
							title="原位保留排版流式双语翻译并缓存至 R2"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition disabled:opacity-50 ${
								mode !== "original"
									? "bg-sky-500/12 text-sky-700 ring-1 ring-sky-500/25 ring-inset dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/30"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							{isTranslating ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
							) : (
								<Languages className={`h-3.5 w-3.5 ${mode !== "original" ? "" : "text-sky-500"}`} />
							)}
							<span className="hidden lg:inline">{mode !== "original" ? "显示原文" : "双语翻译"}</span>
						</button>

						<span className="mx-1 h-4 w-px bg-stone-200 dark:bg-stone-800" />

						<div className="relative" ref={desktopTypoMenuRef}>
							<button
								type="button"
								onClick={() => setShowTypoMenu((v) => !v)}
								title="阅读排版设置（字号 / 字体 / 宽度）"
								className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
									showTypoMenu
										? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
										: "text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								}`}
							>
								<Type className="h-4 w-4" />
							</button>
							{typographyPopover}
						</div>

						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								title="在新标签页打开原文 (o)"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						)}
					</div>
				</div>
			</header>

			{/* Scrollable Editorial Article Content */}
			<div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10">
				<article className={`mx-auto w-full ${articleMaxWidthClass} pb-24 transition-[max-width] duration-200`}>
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

					{/* Translation Control Bar (shown while translating or when translation view is active) */}
					{(mode !== "original" || isTranslating) && (
						<div className="mb-6 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-sky-200/80 bg-sky-50/60 px-3.5 py-2.5 text-xs text-sky-800 dark:border-sky-500/25 dark:bg-sky-950/25 dark:text-sky-200">
							<div className="flex items-center gap-2 tabular-nums">
								{isTranslating && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />}
								<span>
									{isTranslating && translateProgress
										? `正在原位流式翻译 (${translateProgress.current} / ${translateProgress.total})…`
										: isLegacyBilingualView
											? `旧版纯文本缓存（共 ${legacySegments.length} 段）`
											: `原位保留排版（已翻译 ${translatedBlockCount} 块${article.translation?.model ? ` · ${article.translation.model}` : ""}）`}
								</span>
							</div>

							<div className="flex items-center gap-2">
								{!isLegacyBilingualView && (
									<div className="inline-flex rounded-lg bg-white/85 p-0.5 ring-1 ring-sky-200/70 dark:bg-stone-900/80 dark:ring-sky-500/25">
										{(
											[
												["original", "原文"],
												["bilingual", "双语"],
												["translated", "仅译文"],
											] as const
										).map(([val, label]) => (
											<button
												key={val}
												type="button"
												onClick={() => setMode(val)}
												className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
													mode === val
														? "bg-sky-500 text-white shadow-xs"
														: "text-stone-600 hover:text-stone-900 dark:text-stone-300 dark:hover:text-stone-100"
												}`}
											>
												{label}
											</button>
										))}
									</div>
								)}

								{!isTranslating && (
									<button
										type="button"
										onClick={() => handleTranslate(true)}
										className="shrink-0 font-medium underline underline-offset-2 transition hover:text-sky-600 dark:hover:text-sky-100"
									>
										{isLegacyBilingualView ? "升级为原位排版翻译" : "重新翻译"}
									</button>
								)}
							</div>
						</div>
					)}

					{/* Reading Body: In-Place Preserved DOM (Original / Bilingual / Translated) or Legacy V1 Fallback */}
					{isLegacyBilingualView ? (
						<div className="divide-y divide-stone-100 dark:divide-stone-800/80">
							{legacySegments.map((seg, idx) => (
								<div key={idx} className="py-5 first:pt-1">
									<p className="text-[14.5px] leading-[1.75] text-stone-500 dark:text-stone-400">{seg.original}</p>
									<p className="mt-3 border-l-2 border-orange-300/80 pl-3.5 text-[16px] leading-[1.85] text-stone-900 dark:border-orange-500/50 dark:text-stone-100">
										{seg.translated}
									</p>
								</div>
							))}
						</div>
					) : (
						<div
							key={`${article.id}:${article.fulltext_status}:${baseNormalizedHtml.length}`}
							ref={proseRef}
							className={proseClasses}
							dangerouslySetInnerHTML={{ __html: baseNormalizedHtml }}
						/>
					)}
				</article>
			</div>

			{/* Fullscreen Image Lightbox */}
			{lightboxImage && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label="放大查看图片"
					onClick={() => setLightboxImage(null)}
					className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 p-4 backdrop-blur-xs"
				>
					<button
						type="button"
						onClick={() => setLightboxImage(null)}
						aria-label="关闭大图预览"
						className="absolute top-4 right-4 flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-white transition hover:bg-white/25"
					>
						<X className="h-5 w-5" />
					</button>
					<img
						src={lightboxImage.src}
						alt={lightboxImage.alt}
						onClick={(e) => e.stopPropagation()}
						className="max-h-[86vh] max-w-[92vw] rounded-xl object-contain shadow-2xl"
					/>
					{lightboxImage.alt && (
						<p className="mt-3 max-w-xl text-center text-xs text-stone-300">{lightboxImage.alt}</p>
					)}
				</div>
			)}

			{/* Mobile Thumb-Friendly Bottom Action Bar */}
			<footer className="safe-bottom shrink-0 border-t border-stone-200/80 bg-white/95 backdrop-blur-sm md:hidden dark:border-stone-800/80 dark:bg-stone-950/95">
				<div className="grid grid-cols-6 gap-0.5 px-1.5 py-1.5">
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
						onClick={() => onToggleDislike(article)}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:bg-stone-100 dark:active:bg-stone-800 ${
							article.is_disliked ? "text-rose-600 dark:text-rose-400" : "text-stone-600 dark:text-stone-300"
						}`}
					>
						<ThumbsDown className={`h-4 w-4 ${article.is_disliked ? "fill-rose-500 text-rose-500" : ""}`} />
						<span>无感</span>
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
							mode !== "original" ? "text-sky-600 dark:text-sky-400" : "text-stone-600 dark:text-stone-300"
						}`}
					>
						{isTranslating ? <Loader2 className="h-4 w-4 animate-spin text-sky-500" /> : <Languages className="h-4 w-4" />}
						<span>{mode !== "original" ? "原文" : "翻译"}</span>
					</button>
				</div>
			</footer>
		</main>
	);
}
