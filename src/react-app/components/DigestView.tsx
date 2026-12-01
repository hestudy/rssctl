import { Loader2, Menu, Newspaper, Sparkles } from "lucide-react";
import { useState } from "react";
import type { DigestRecord } from "../../shared/types";

interface DigestViewProps {
	digests: DigestRecord[];
	isLoading: boolean;
	isGenerating: boolean;
	onGenerate: () => void;
	onOpenMobileMenu: () => void;
}

function renderSimpleMarkdown(md: string): string {
	return md
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/^### (.+)$/gm, "<h3>$1</h3>")
		.replace(/^## (.+)$/gm, "<h2>$1</h2>")
		.replace(/^# (.+)$/gm, "<h1>$1</h1>")
		.replace(/^> (.+)$/gm, "<blockquote>$1</blockquote>")
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/^- (.+)$/gm, "<li>$1</li>")
		.replace(/(<li>.*<\/li>\n?)+/g, (match) => `<ul>${match}</ul>`)
		.replace(/\n{2,}/g, "</p><p>")
		.replace(/^(?!<[hubl])/gm, "")
		.replace(/\n/g, "<br/>");
}

export function DigestView({
	digests,
	isLoading,
	isGenerating,
	onGenerate,
	onOpenMobileMenu,
}: DigestViewProps) {
	const [selectedDate, setSelectedDate] = useState<string | null>(null);
	const current = digests.find((d) => d.digest_date === selectedDate) || digests[0] || null;

	return (
		<div className="flex flex-1 flex-col overflow-hidden bg-white dark:bg-stone-950">
			{/* Top Header Bar (fixed 56px datum height) */}
			<header className="safe-top shrink-0 border-b border-stone-200/80 bg-white/90 backdrop-blur-sm dark:border-stone-800/80 dark:bg-stone-950/90">
				<div className="flex h-14 items-center justify-between gap-3 px-4 sm:px-5">
					<div className="flex min-w-0 items-center gap-2.5">
						<button
							type="button"
							onClick={onOpenMobileMenu}
							aria-label="打开导航菜单"
							className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 md:hidden dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							<Menu className="h-5 w-5" />
						</button>
						<Newspaper className="h-4.5 w-4.5 shrink-0 text-orange-500" />
						<h2 className="truncate text-[15px] font-bold tracking-tight text-stone-900 dark:text-stone-100">
							AI 每日简报
						</h2>
					</div>
					<button
						type="button"
						onClick={onGenerate}
						disabled={isGenerating}
						className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-orange-500 px-3 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 disabled:opacity-50"
					>
						{isGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
						<span>生成今日简报</span>
					</button>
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
								className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium tabular-nums transition ${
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
				<div className="hidden w-60 shrink-0 overflow-y-auto border-r border-stone-200/80 bg-stone-50/90 p-2.5 sm:block dark:border-stone-800/80 dark:bg-stone-900/30">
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
										className={`block w-full rounded-xl border px-3.5 py-3 text-left transition-all ${
											active
												? "border-orange-200/90 bg-orange-50/90 shadow-2xs dark:border-orange-500/35 dark:bg-orange-950/35"
												: "border-stone-200/60 bg-white/90 hover:border-stone-300/80 hover:bg-white dark:border-stone-800/70 dark:bg-stone-900/50 dark:hover:border-stone-700/80 dark:hover:bg-stone-900/90"
										}`}
									>
										<div
											className={`text-[13px] font-semibold tabular-nums ${
												active ? "text-orange-700 dark:text-orange-300" : "text-stone-800 dark:text-stone-200"
											}`}
										>
											{d.digest_date}
										</div>
										<div className="mt-1 text-[11px] text-stone-500 tabular-nums dark:text-stone-400">
											精选 {d.article_count} 篇
										</div>
									</button>
								);
							})}
						</div>
					)}
				</div>

				{/* Digest Content (matching 680px editorial measure) */}
				<div className="flex-1 overflow-y-auto bg-white px-5 py-7 sm:px-10 sm:py-10 dark:bg-stone-950">
					{current ? (
						<div className="mx-auto w-full max-w-[680px] pb-20">
							<div className="mb-6 flex flex-wrap items-center gap-2 border-b border-stone-100 pb-4 text-xs text-stone-400 tabular-nums dark:border-stone-800/80 dark:text-stone-500">
								<span>生成时间：{new Date(current.created_at * 1000).toLocaleString("zh-CN")}</span>
								<span>·</span>
								<span>收录 {current.article_count} 篇文章</span>
							</div>
							<div
								className="article-prose"
								dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(current.content_md) }}
							/>
						</div>
					) : (
						<div className="flex h-full flex-col items-center justify-center px-6 text-center text-stone-400">
							<Sparkles className="mb-3.5 h-10 w-10 opacity-30" />
							<p className="text-sm font-medium text-stone-500 dark:text-stone-400">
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
