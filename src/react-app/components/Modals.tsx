import { Check, Copy, Download, Loader2, Mail, Send, Trash2, Upload, X } from "lucide-react";
import { useState } from "react";
import type { AppSettings, Feed, Folder, FulltextMode } from "../../shared/types";
import { api, type Capabilities } from "../lib/api";

function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
	return (
		<div
			className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4 backdrop-blur-xs"
			onClick={onClose}
		>
			<div
				className="safe-bottom max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-stone-200 bg-white p-5 shadow-xl sm:rounded-2xl dark:border-stone-800 dark:bg-stone-900"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="mb-4 flex items-center justify-between">
					<h3 className="text-base font-bold text-stone-900 dark:text-stone-100">{title}</h3>
					<button
						type="button"
						onClick={onClose}
						className="rounded-lg p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800"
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
					<label className="mb-1 block text-xs font-semibold text-stone-600 dark:text-stone-300">Feed URL *</label>
					<input
						type="url"
						required
						autoFocus
						placeholder="https://blog.cloudflare.com/rss/"
						value={feedUrl}
						onChange={(e) => setFeedUrl(e.target.value)}
						className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm outline-none focus:border-orange-500 focus:bg-white dark:border-stone-700 dark:bg-stone-800"
					/>
				</div>

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div>
						<label className="mb-1 block text-xs font-semibold text-stone-600 dark:text-stone-300">自定义名称（可选）</label>
						<input
							type="text"
							placeholder="留空自动识别"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm outline-none focus:border-orange-500 dark:border-stone-700 dark:bg-stone-800"
						/>
					</div>
					<div>
						<label className="mb-1 block text-xs font-semibold text-stone-600 dark:text-stone-300">分组</label>
						<select
							value={folderId}
							onChange={(e) => setFolderId(e.target.value)}
							className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm outline-none focus:border-orange-500 dark:border-stone-700 dark:bg-stone-800"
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
					<label className="mb-1 block text-xs font-semibold text-stone-600 dark:text-stone-300">全文抓取策略</label>
					<select
						value={fulltextMode}
						onChange={(e) => setFulltextMode(e.target.value as FulltextMode)}
						className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm outline-none focus:border-orange-500 dark:border-stone-700 dark:bg-stone-800"
					>
						<option value="auto">智能判断（摘要过短时自动抓取全文）</option>
						<option value="always">总是抓取原文全文</option>
						<option value="browser">优先使用 Browser Run 渲染抓取</option>
						<option value="off">关闭（仅保留 RSS 原生内容）</option>
					</select>
				</div>

				<div className="flex flex-col gap-2 rounded-xl bg-stone-50 p-3 text-xs dark:bg-stone-800/60">
					<label className="flex items-center gap-2">
						<input
							type="checkbox"
							checked={aiEnabled}
							onChange={(e) => setAiEnabled(e.target.checked)}
							className="accent-orange-500"
						/>
						<span>新文章入库自动生成 AI 摘要、中文标题与推荐度评分</span>
					</label>
					<label className="flex items-center gap-2">
						<input
							type="checkbox"
							checked={autoTranslate}
							onChange={(e) => setAutoTranslate(e.target.checked)}
							className="accent-orange-500"
						/>
						<span>自动翻译全文（建议仅对高价值英文精读源开启，以节省免费 AI 额度）</span>
					</label>
				</div>

				<div className="flex justify-end gap-2 pt-2">
					<button
						type="button"
						onClick={onClose}
						className="rounded-xl px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800"
					>
						取消
					</button>
					<button
						type="submit"
						disabled={submitting}
						className="flex items-center gap-1.5 rounded-xl bg-orange-500 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-600 disabled:opacity-50"
					>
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
	const [aiEnabled, setAiEnabled] = useState(feed.ai_summary_enabled === 1);
	const [autoTranslate, setAutoTranslate] = useState(feed.auto_translate === 1);
	const [isPaused, setIsPaused] = useState(feed.is_paused === 1);
	const [saving, setSaving] = useState(false);

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		setSaving(true);
		try {
			await api.updateFeed(feed.id, {
				title,
				folder_id: folderId || null,
				fulltext_mode: fulltextMode,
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
				<div className="rounded-lg bg-stone-100 px-3 py-2 text-xs break-all text-stone-500 dark:bg-stone-800 dark:text-stone-400">
					{feed.feed_url}
				</div>

				{feed.last_error && (
					<div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
						最近错误（连续 {feed.error_count} 次）：{feed.last_error}
					</div>
				)}

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div>
						<label className="mb-1 block text-xs font-semibold">名称</label>
						<input
							type="text"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-800"
						/>
					</div>
					<div>
						<label className="mb-1 block text-xs font-semibold">分组</label>
						<select
							value={folderId}
							onChange={(e) => setFolderId(e.target.value)}
							className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-800"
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

				{feed.type === "rss" && (
					<div>
						<label className="mb-1 block text-xs font-semibold">全文抓取策略</label>
						<select
							value={fulltextMode}
							onChange={(e) => setFulltextMode(e.target.value as FulltextMode)}
							className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-800"
						>
							<option value="auto">智能判断</option>
							<option value="always">总是抓取原文全文</option>
							<option value="browser">优先 Browser Run 渲染</option>
							<option value="off">关闭</option>
						</select>
					</div>
				)}

				<div className="space-y-2 rounded-xl bg-stone-50 p-3 text-xs dark:bg-stone-800/60">
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={aiEnabled} onChange={(e) => setAiEnabled(e.target.checked)} className="accent-orange-500" />
						<span>开启入库自动 AI 摘要</span>
					</label>
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={autoTranslate} onChange={(e) => setAutoTranslate(e.target.checked)} className="accent-orange-500" />
						<span>开启入库自动全文翻译</span>
					</label>
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={isPaused} onChange={(e) => setIsPaused(e.target.checked)} className="accent-orange-500" />
						<span>暂停定时抓取</span>
					</label>
				</div>

				<div className="flex items-center justify-between pt-2">
					<button
						type="button"
						onClick={handleDelete}
						className="flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
					>
						<Trash2 className="h-3.5 w-3.5" />
						取消订阅
					</button>
					<div className="flex gap-2">
						<button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-xs font-semibold text-stone-500">
							取消
						</button>
						<button
							type="submit"
							disabled={saving}
							className="rounded-xl bg-orange-500 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-600 disabled:opacity-50"
						>
							保存
						</button>
					</div>
				</div>
			</form>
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
			<div className="space-y-4">
				<div className="flex items-center justify-between rounded-xl border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-800/50">
					<div>
						<p className="text-xs font-semibold text-stone-800 dark:text-stone-100">导出当前订阅</p>
						<p className="text-[11px] text-stone-500">下载标准 OPML 2.0 文件作为备份</p>
					</div>
					<a
						href="/api/opml/export"
						download="cf-rss-subscriptions.opml"
						className="flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
					>
						<Download className="h-3.5 w-3.5" />
						导出 OPML
					</a>
				</div>

				<div>
					<label className="mb-1.5 flex items-center justify-between text-xs font-semibold">
						<span>导入 OPML 文件或粘贴 XML</span>
						<label className="flex cursor-pointer items-center gap-1 text-orange-600 hover:underline">
							<Upload className="h-3.5 w-3.5" />
							选择文件
							<input type="file" accept=".opml,.xml,text/xml" onChange={handleFile} className="hidden" />
						</label>
					</label>
					<textarea
						rows={7}
						value={xmlText}
						onChange={(e) => setXmlText(e.target.value)}
						placeholder='<opml version="2.0"><body>...</body></opml>'
						className="w-full rounded-xl border border-stone-200 bg-stone-50 p-3 font-mono text-xs outline-none focus:border-orange-500 dark:border-stone-700 dark:bg-stone-800"
					/>
				</div>

				<div className="flex justify-end gap-2">
					<button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-xs font-semibold text-stone-500">
						关闭
					</button>
					<button
						type="button"
						onClick={handleImport}
						disabled={importing || !xmlText.trim()}
						className="flex items-center gap-1.5 rounded-xl bg-orange-500 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-600 disabled:opacity-50"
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
	capabilities,
	onClose,
	onSaved,
	onNewsletterSimulated,
	onNotify,
}: {
	settings: AppSettings;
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
				<div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 dark:border-amber-500/30 dark:bg-amber-950/20">
					<div className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-amber-800 dark:text-amber-300">
						<Mail className="h-4 w-4" />
						Newsletter 邮件转 RSS（Cloudflare Email Routing）
					</div>
					<p className="text-[11px] leading-relaxed text-amber-900/80 dark:text-amber-200/80">
						在 Cloudflare Dashboard 开启域名的 <strong>Email Routing</strong>，将收件地址（或 Catch-all）路由到本 Worker（
						<code>cf-rss</code>），发往该邮箱的所有 Newsletter 将自动剥离追踪像素并生成 AI 摘要。
					</p>
					<div className="mt-2.5 flex items-center gap-2">
						<input
							type="text"
							value={form.newsletter_address}
							onChange={(e) => setForm({ ...form, newsletter_address: e.target.value })}
							className="flex-1 rounded-lg border border-amber-300/80 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-amber-500/30 dark:bg-stone-900"
						/>
						<button
							type="button"
							onClick={copyAddress}
							className="flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-stone-900 dark:text-amber-200"
						>
							{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
							{copied ? "已复制" : "复制"}
						</button>
					</div>
					<button
						type="button"
						onClick={handleSimulateNewsletter}
						disabled={simulating}
						className="mt-2.5 flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
					>
						{simulating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
						<span>发送一封测试 Newsletter（本地联调）</span>
					</button>
				</div>

				{/* AI Settings */}
				<div className="space-y-3">
					<h4 className="text-xs font-bold tracking-wider text-stone-500 uppercase">AI 摘要与翻译配置</h4>

					<label className="flex items-center gap-2 text-xs">
						<input
							type="checkbox"
							checked={form.ai_enabled === "true"}
							onChange={(e) => setForm({ ...form, ai_enabled: e.target.checked ? "true" : "false" })}
							className="accent-orange-500"
						/>
						<span>启用新文章自动 AI 摘要 / 标题翻译 / 推荐度评分</span>
					</label>

					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div>
							<label className="mb-1 block text-xs font-semibold">AI 引擎</label>
							<select
								value={form.ai_provider}
								onChange={(e) => setForm({ ...form, ai_provider: e.target.value as AppSettings["ai_provider"] })}
								className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-stone-700 dark:bg-stone-800"
							>
								<option value="workers-ai">Workers AI（免费额度优先）</option>
								<option value="openai-compatible">外部 OpenAI 兼容 / AI Gateway</option>
							</select>
						</div>
						<div>
							<label className="mb-1 block text-xs font-semibold">目标语言</label>
							<select
								value={form.target_language}
								onChange={(e) => setForm({ ...form, target_language: e.target.value })}
								className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-stone-700 dark:bg-stone-800"
							>
								<option value="zh-CN">简体中文 (zh-CN)</option>
								<option value="zh-TW">繁體中文 (zh-TW)</option>
								<option value="en">English (en)</option>
							</select>
						</div>
					</div>

					{form.ai_provider === "workers-ai" ? (
						<div>
							<label className="mb-1 block text-xs font-semibold">Workers AI 模型</label>
							<input
								type="text"
								value={form.ai_model}
								onChange={(e) => setForm({ ...form, ai_model: e.target.value })}
								className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-xs dark:border-stone-700 dark:bg-stone-800"
							/>
							<p className="mt-1 text-[11px] text-stone-400">
								性价比首选：<code>@cf/zai-org/glm-4.7-flash</code>（$0.06/M 输入，Free 套餐可用）；进阶可选{" "}
								<code>@cf/deepseek-ai/deepseek-v4.1-flash-1017</code>（需 Paid）或 <code>@cf/qwen/qwen3.8-27b</code>
							</p>
						</div>
					) : (
						<div className="space-y-2.5">
							<div>
								<label className="mb-1 block text-xs font-semibold">OpenAI 兼容 Base URL（推荐填 AI Gateway 地址）</label>
								<input
									type="url"
									placeholder="https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/deepseek"
									value={form.external_ai_base_url}
									onChange={(e) => setForm({ ...form, external_ai_base_url: e.target.value })}
									className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-xs dark:border-stone-700 dark:bg-stone-800"
								/>
							</div>
							<div>
								<label className="mb-1 block text-xs font-semibold">模型 ID</label>
								<input
									type="text"
									placeholder="deepseek-chat / gemini-2.5-flash"
									value={form.external_ai_model}
									onChange={(e) => setForm({ ...form, external_ai_model: e.target.value })}
									className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-xs dark:border-stone-700 dark:bg-stone-800"
								/>
							</div>
							{!capabilities.hasExternalAiKey && (
								<p className="text-[11px] text-amber-600">
									提示：尚未检测到 <code>EXTERNAL_AI_API_KEY</code> Secret，请通过{" "}
									<code>pnpm wrangler secret put EXTERNAL_AI_API_KEY</code> 配置。
								</p>
							)}
						</div>
					)}

					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div>
							<label className="mb-1 block text-xs font-semibold">每日简报最低评分</label>
							<select
								value={form.digest_min_score}
								onChange={(e) => setForm({ ...form, digest_min_score: e.target.value })}
								className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-stone-700 dark:bg-stone-800"
							>
								<option value="3">3★ 及以上</option>
								<option value="4">4★ 及以上（推荐）</option>
								<option value="5">仅 5★ 必读</option>
							</select>
						</div>
						<div>
							<label className="mb-1 block text-xs font-semibold">新订阅默认全文模式</label>
							<select
								value={form.default_fulltext_mode}
								onChange={(e) => setForm({ ...form, default_fulltext_mode: e.target.value as FulltextMode })}
								className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-stone-700 dark:bg-stone-800"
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
				<div className="flex flex-wrap gap-2 border-t border-stone-200 pt-3 text-[11px] text-stone-500 dark:border-stone-800">
					<span>Browser Run: {capabilities.hasBrowserBinding ? "✅ 已绑定" : "⚠️ 未绑定"}</span>
					<span>·</span>
					<span>图片代理签名: {capabilities.hasImageProxySecret ? "✅ 已启用" : "⚠️ 未设 Secret"}</span>
					<span>·</span>
					<span>AI Gateway: {capabilities.hasAiGateway ? "✅ 已配置" : "直连模式"}</span>
				</div>

				<div className="flex justify-end gap-2 pt-1">
					<button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-xs font-semibold text-stone-500">
						取消
					</button>
					<button
						type="submit"
						disabled={saving}
						className="rounded-xl bg-orange-500 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-600 disabled:opacity-50"
					>
						保存设置
					</button>
				</div>
			</form>
		</ModalShell>
	);
}
