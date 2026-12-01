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
		<div className="flex flex-1 flex-col overflow-hidden bg-stone-50/40 dark:bg-stone-950">
			<header className="safe-top flex items-center justify-between border-b border-stone-200 bg-white px-4 py-3 dark:border-stone-800 dark:bg-stone-950">
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={onOpenMobileMenu}
						aria-label="打开导航菜单"
						className="rounded-lg p-1.5 text-stone-500 hover:bg-stone-100 md:hidden dark:hover:bg-stone-800"
					>
						<Menu className="h-5 w-5" />
					</button>
					<Newspaper className="h-5 w-5 text-orange-500" />
					<h2 className="text-sm font-bold text-stone-900 dark:text-stone-100">AI 每日简报</h2>
				</div>
				<button
					type="button"
					onClick={onGenerate}
					disabled={isGenerating}
					className="flex items-center gap-1.5 rounded-lg bg-orange-500 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 disabled:opacity-50"
				>
					{isGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
					<span>生成今日简报</span>
				</button>
			</header>

			{/* Mobile Horizontal Date Switcher */}
			{digests.length > 0 && (
				<div className="no-scrollbar flex shrink-0 items-center gap-2 overflow-x-auto border-b border-stone-200 bg-white/80 px-3 py-2 sm:hidden dark:border-stone-800 dark:bg-stone-950">
					{digests.map((d) => {
						const active = current?.digest_date === d.digest_date;
						return (
							<button
								key={d.id}
								type="button"
								onClick={() => setSelectedDate(d.digest_date)}
								className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium transition ${
									active
										? "bg-orange-500 text-white"
										: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300"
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
				<div className="hidden w-56 shrink-0 overflow-y-auto border-r border-stone-200 bg-white p-2.5 sm:block dark:border-stone-800 dark:bg-stone-950">
					{isLoading ? (
						<p className="p-3 text-xs text-stone-400">加载中…</p>
					) : digests.length === 0 ? (
						<p className="p-3 text-xs text-stone-400">还没有生成过简报，点击右上角立即生成。</p>
					) : (
						<div className="space-y-1">
							{digests.map((d) => (
								<button
									key={d.id}
									type="button"
									onClick={() => setSelectedDate(d.digest_date)}
									className={`block w-full rounded-lg px-3 py-2 text-left transition ${
										current?.digest_date === d.digest_date
											? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
											: "text-stone-700 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-900"
									}`}
								>
									<div className="text-xs font-semibold">{d.digest_date}</div>
									<div className="mt-0.5 text-[11px] text-stone-500">精选 {d.article_count} 篇</div>
								</button>
							))}
						</div>
					)}
				</div>

				{/* Digest Content */}
				<div className="flex-1 overflow-y-auto px-6 py-8">
					{current ? (
						<div className="mx-auto max-w-3xl">
							<div className="mb-4 text-xs text-stone-400">
								生成时间：{new Date(current.created_at * 1000).toLocaleString("zh-CN")} · 收录 {current.article_count} 篇文章
							</div>
							<div
								className="article-prose"
								dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(current.content_md) }}
							/>
						</div>
					) : (
						<div className="flex h-full flex-col items-center justify-center text-center text-stone-400">
							<Sparkles className="mb-3 h-10 w-10 opacity-30" />
							<p className="text-sm font-medium text-stone-500">每天早上自动汇总过去 24 小时的高分精选</p>
							<p className="mt-1 text-xs">你也可以点击右上角「立即生成今日简报」随时体验</p>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
