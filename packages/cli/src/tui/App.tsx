import type { RssService } from "@rssctl/core";
import type { Article, ArticleCompact, Digest, FeedWithStats } from "@rssctl/shared";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { formatTimestamp } from "../output.js";
import { APP_VERSION, checkForUpdate } from "../version.js";

type ViewMode = "unread" | "all" | "starred" | "annotated" | "digests" | "feeds";
type InputOverlay = null | "search" | "add-feed";

interface TuiAppProps {
	service: RssService;
	starterOpmlLoader?: () => string;
}

function truncate(str: string, max: number): string {
	if (max <= 1) return str.slice(0, Math.max(0, max));
	if (str.length <= max) return str;
	return `${str.slice(0, max - 1)}…`;
}

function wrapLines(text: string, width: number): string[] {
	const safeWidth = Math.max(20, width);
	const out: string[] = [];
	for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (!rawLine) {
			out.push("");
			continue;
		}
		let remaining = rawLine;
		while (remaining.length > safeWidth) {
			out.push(remaining.slice(0, safeWidth));
			remaining = remaining.slice(safeWidth);
		}
		out.push(remaining);
	}
	return out;
}

const ONBOARDING_OPTIONS = [
	{
		key: "starter",
		label: "1. 导入 239 个精选中文/科技订阅源并立即抓取（推荐，约 8 秒）",
		desc: "包含博客与科技、新闻与资讯、微信公众号、播客，开箱即读",
	},
	{
		key: "custom",
		label: "2. 手动输入我的第一个 RSS / Atom 链接",
		desc: "直接粘贴任意博客或网站 Feed URL 立即订阅并抓取",
	},
	{
		key: "empty",
		label: "3. 直接进入空阅读器（稍后再导入或配置云同步）",
		desc: "随时可在界面内按 a 添加订阅，或用 rssctl config set 接入云同步",
	},
] as const;

export function TuiApp({ service, starterOpmlLoader }: TuiAppProps) {
	const { exit } = useApp();
	const { stdout } = useStdout();
	const termRows = stdout?.rows ?? 32;
	const termCols = stdout?.columns ?? 120;

	const initialStats = useMemo(() => service.getStats(), [service]);
	const [stats, setStats] = useState(initialStats);
	const [onboarding, setOnboarding] = useState(() => initialStats.feeds === 0);
	const [onboardingIndex, setOnboardingIndex] = useState(0);
	const [onboardingCustomUrl, setOnboardingCustomUrl] = useState<string | null>(null);
	const [onboardingStatus, setOnboardingStatus] = useState<string | null>(null);

	const [mode, setMode] = useState<ViewMode>("unread");
	const [selectedFeedId, setSelectedFeedId] = useState<string | null>(null);
	const [selectedFeedTitle, setSelectedFeedTitle] = useState<string | null>(null);
	const [overlay, setOverlay] = useState<InputOverlay>(null);
	const [promptInput, setPromptInput] = useState("");
	const [activeSearch, setActiveSearch] = useState<string | null>(null);

	const [articles, setArticles] = useState<ArticleCompact[]>([]);
	const [feeds, setFeeds] = useState<FeedWithStats[]>([]);
	const [digests, setDigests] = useState<Digest[]>([]);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [currentArticle, setCurrentArticle] = useState<Article | null>(null);
	const [readerScroll, setReaderScroll] = useState(0);
	const [statusMsg, setStatusMsg] = useState<string>("Ready · press a to add feed, r to sync");
	const [busy, setBusy] = useState(false);
	const [updateVersion, setUpdateVersion] = useState<string | null>(null);

	const listHeight = Math.max(8, termRows - 6);
	const leftWidth = Math.max(30, Math.floor(termCols * 0.38));
	const rightWidth = Math.max(36, termCols - leftWidth - 4);

	// Silent background update check (cached 24h in SQLite meta, never blocks UI)
	useEffect(() => {
		let cancelled = false;
		checkForUpdate(service, { force: false, timeoutMs: 3500 })
			.then((res) => {
				if (!cancelled && res.updateAvailable && res.latestVersion) {
					setUpdateVersion(res.latestVersion);
				}
			})
			.catch(() => {
				// Ignore offline errors
			});
		return () => {
			cancelled = true;
		};
	}, [service]);

	const reloadData = useCallback(() => {
		setStats(service.getStats());
		if (mode === "feeds") {
			const nextFeeds = service.listFeeds();
			setFeeds(nextFeeds);
			setSelectedIndex((idx) => Math.min(idx, Math.max(0, nextFeeds.length - 1)));
			return;
		}
		if (mode === "digests") {
			const nextDigests = service.listDigests({ limit: 50 });
			setDigests(nextDigests);
			setSelectedIndex((idx) => Math.min(idx, Math.max(0, nextDigests.length - 1)));
			return;
		}
		const nextArticles = activeSearch
			? service.searchArticles(activeSearch, {
					unread: mode === "unread" ? true : undefined,
					starred: mode === "starred" ? true : undefined,
					feedId: selectedFeedId ?? undefined,
					limit: 100,
				})
			: service.listArticles({
					unread: mode === "unread" ? true : undefined,
					starred: mode === "starred" ? true : undefined,
					annotated: mode === "annotated" ? true : undefined,
					feedId: selectedFeedId ?? undefined,
					sort: mode === "annotated" ? "score" : "latest",
					limit: 120,
				});
		setArticles(nextArticles);
		setSelectedIndex((idx) => Math.min(idx, Math.max(0, nextArticles.length - 1)));
	}, [service, mode, activeSearch, selectedFeedId]);

	useEffect(() => {
		if (!onboarding) {
			reloadData();
		}
	}, [onboarding, reloadData]);

	const runStarterOnboarding = useCallback(() => {
		if (busy) return;
		setBusy(true);
		setOnboardingStatus("正在导入 239 个精选订阅源...");
		try {
			if (!starterOpmlLoader) {
				throw new Error("未找到内置 starter-feeds.opml");
			}
			const xml = starterOpmlLoader();
			const res = service.importOpml(xml);
			setOnboardingStatus(`已导入 ${res.imported} 个订阅源，正在 20 并发抓取最新文章（约 8 秒）...`);
			service
				.sync({ skipCloud: true, force: true })
				.then((summary) => {
					setOnboarding(false);
					setStatusMsg(
						`初始化完成：导入 ${res.imported} 个源，抓取 ${summary.articlesInserted} 篇文章（${summary.feedErrors.length} 个失败）`,
					);
					reloadData();
				})
				.catch((err) => {
					setOnboarding(false);
					setStatusMsg(`已导入 ${res.imported} 个源，抓取部分失败: ${err instanceof Error ? err.message : String(err)}`);
					reloadData();
				})
				.finally(() => setBusy(false));
		} catch (err) {
			setOnboardingStatus(`导入失败: ${err instanceof Error ? err.message : String(err)}`);
			setBusy(false);
		}
	}, [busy, starterOpmlLoader, service, reloadData]);

	const submitCustomFeed = useCallback(
		(rawUrl: string, fromOnboarding: boolean) => {
			const url = rawUrl.trim();
			if (!url) return;
			setBusy(true);
			const normalizedUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
			if (fromOnboarding) {
				setOnboardingStatus(`正在订阅并抓取 ${normalizedUrl} ...`);
			} else {
				setStatusMsg(`Adding & fetching ${normalizedUrl}...`);
			}
			service
				.addFeed({ url: normalizedUrl, fetchNow: true })
				.then((res) => {
					if (fromOnboarding) {
						setOnboardingCustomUrl(null);
						setOnboarding(false);
					}
					setStatusMsg(
						`Subscribed "${res.feed.title}" (+${res.fetchResult?.inserted ?? 0} articles${res.fetchResult?.error ? `, err: ${res.fetchResult.error}` : ""})`,
					);
					reloadData();
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					if (fromOnboarding) setOnboardingStatus(`添加失败: ${msg}`);
					else setStatusMsg(`Add feed failed: ${msg}`);
				})
				.finally(() => setBusy(false));
		},
		[service, reloadData],
	);

	const selectedArticleCompact =
		mode !== "feeds" && mode !== "digests" ? (articles[selectedIndex] ?? null) : null;
	const selectedDigest = mode === "digests" ? (digests[selectedIndex] ?? null) : null;

	useEffect(() => {
		let cancelled = false;
		if (onboarding || !selectedArticleCompact) {
			setCurrentArticle(null);
			return;
		}
		setReaderScroll(0);
		service.getArticle(selectedArticleCompact.id).then((full) => {
			if (!cancelled) setCurrentArticle(full);
		});
		return () => {
			cancelled = true;
		};
	}, [onboarding, service, selectedArticleCompact?.id]);

	useEffect(() => {
		setReaderScroll(0);
	}, [selectedDigest?.id]);

	const readerLines = useMemo(() => {
		const contentWidth = rightWidth - 4;
		if (mode === "digests") {
			if (!selectedDigest) return ["No digests yet. Ask your Agent to run `rssctl digest save`."];
			const header = [
				`# ${selectedDigest.title}`,
				`${selectedDigest.editionDate} · ${selectedDigest.kind} · by ${selectedDigest.createdBy || "agent"} · ${selectedDigest.articleIds.length} articles`,
				"─".repeat(Math.min(contentWidth, 60)),
				"",
			];
			return [...header, ...wrapLines(selectedDigest.contentMd, contentWidth)];
		}
		if (mode === "feeds") {
			const feed = feeds[selectedIndex];
			if (!feed) return ["No feeds subscribed yet. Press `a` to add a feed or run `rssctl init --starter`."];
			return [
				`Feed: ${feed.title}`,
				`URL:  ${feed.feedUrl}`,
				`Folder: ${feed.folderName || "(none)"} · Type: ${feed.type}`,
				`Unread: ${feed.unreadCount} / Total: ${feed.totalCount}`,
				`Last fetch: ${formatTimestamp(feed.lastFetchedAt)}`,
				feed.lastError ? `Last error: ${feed.lastError}` : "Status: OK",
				"",
				"Press Enter to view articles from this feed.",
			];
		}
		if (!currentArticle) {
			return [
				"No articles in this view.",
				"",
				"Tips:",
				"  • Press `a` to subscribe to a new RSS/Atom feed",
				"  • Press `r` to sync cloud subscriptions & fetch RSS feeds",
				"  • Press `2` to view all articles (including read)",
				"  • Press `d` to view Agent-generated digests",
			];
		}

		const lines: string[] = [];
		const displayTitle = currentArticle.annotation.titleZh
			? `${currentArticle.annotation.titleZh} (${currentArticle.title})`
			: currentArticle.title;
		lines.push(...wrapLines(displayTitle, contentWidth));
		lines.push(
			truncate(
				`${currentArticle.feedTitle} · ${formatTimestamp(currentArticle.publishedAt)} · ${currentArticle.fulltextStatus} · ${currentArticle.wordCount}w`,
				contentWidth,
			),
		);
		if (currentArticle.url) {
			lines.push(truncate(currentArticle.url, contentWidth));
		}
		lines.push("─".repeat(Math.min(contentWidth, 60)));

		const ann = currentArticle.annotation;
		if (ann.tldr || ann.summary || ann.score != null || ann.tags.length > 0 || ann.notes) {
			const metaParts: string[] = [];
			if (ann.score != null) metaParts.push(`Score: ${ann.score}/5`);
			if (ann.tags.length > 0) metaParts.push(`Tags: ${ann.tags.join(", ")}`);
			if (ann.annotatedBy) metaParts.push(`By: ${ann.annotatedBy}`);
			lines.push(`[Agent Annotation] ${metaParts.join(" · ")}`);
			if (ann.tldr) {
				lines.push(...wrapLines(`TL;DR: ${ann.tldr}`, contentWidth));
			}
			if (ann.summary) {
				lines.push("");
				lines.push(...wrapLines(ann.summary, contentWidth));
			}
			if (ann.notes) {
				lines.push("");
				lines.push(...wrapLines(`Notes: ${ann.notes}`, contentWidth));
			}
			lines.push("─".repeat(Math.min(contentWidth, 60)));
		}

		lines.push("");
		lines.push(...wrapLines(currentArticle.contentMd || currentArticle.excerpt || "(empty)", contentWidth));
		return lines;
	}, [mode, selectedDigest, feeds, selectedIndex, currentArticle, rightWidth]);

	const activeListLength = mode === "feeds" ? feeds.length : mode === "digests" ? digests.length : articles.length;

	useInput((input, key) => {
		if (key.ctrl && input === "c") {
			exit();
			return;
		}

		// Onboarding screen input handling
		if (onboarding) {
			if (busy) return;
			if (onboardingCustomUrl !== null) {
				if (key.escape) {
					setOnboardingCustomUrl(null);
					setOnboardingStatus(null);
					return;
				}
				if (key.return) {
					submitCustomFeed(onboardingCustomUrl, true);
					return;
				}
				if (key.backspace || key.delete) {
					setOnboardingCustomUrl((s) => (s ? s.slice(0, -1) : ""));
					return;
				}
				if (input && !key.ctrl && !key.meta) {
					setOnboardingCustomUrl((s) => `${s ?? ""}${input}`);
				}
				return;
			}

			if (input === "q") {
				exit();
				return;
			}
			if (input === "j" || key.downArrow) {
				setOnboardingIndex((i) => Math.min(ONBOARDING_OPTIONS.length - 1, i + 1));
				return;
			}
			if (input === "k" || key.upArrow) {
				setOnboardingIndex((i) => Math.max(0, i - 1));
				return;
			}
			const picked =
				input === "1"
					? 0
					: input === "2"
						? 1
						: input === "3"
							? 2
							: key.return
								? onboardingIndex
								: -1;
			if (picked === 0) {
				runStarterOnboarding();
			} else if (picked === 1) {
				setOnboardingCustomUrl("");
				setOnboardingStatus(null);
			} else if (picked === 2) {
				setOnboarding(false);
				setStatusMsg("已进入空阅读器 · 按 a 添加订阅源");
			}
			return;
		}

		// Inline prompt overlays (search or add-feed)
		if (overlay) {
			if (key.escape) {
				setOverlay(null);
				setPromptInput("");
				return;
			}
			if (key.return) {
				const value = promptInput.trim();
				const currentOverlay = overlay;
				setOverlay(null);
				setPromptInput("");
				if (currentOverlay === "search") {
					setActiveSearch(value || null);
					if (mode === "feeds" || mode === "digests") setMode("all");
					setSelectedIndex(0);
					setStatusMsg(value ? `Search: "${value}"` : "Cleared search");
				} else if (currentOverlay === "add-feed" && value) {
					submitCustomFeed(value, false);
				}
				return;
			}
			if (key.backspace || key.delete) {
				setPromptInput((s) => s.slice(0, -1));
				return;
			}
			if (input && !key.ctrl && !key.meta) {
				setPromptInput((s) => s + input);
			}
			return;
		}

		if (input === "q") {
			exit();
			return;
		}
		if (input === "/") {
			setOverlay("search");
			setPromptInput(activeSearch || "");
			return;
		}
		if (input === "a" && !busy) {
			setOverlay("add-feed");
			setPromptInput("");
			return;
		}
		if (key.escape) {
			if (activeSearch || selectedFeedId) {
				setActiveSearch(null);
				setSelectedFeedId(null);
				setSelectedFeedTitle(null);
				setStatusMsg("Cleared filter");
			}
			return;
		}

		// Navigation
		if (input === "j" || key.downArrow) {
			setSelectedIndex((i) => Math.min(Math.max(0, activeListLength - 1), i + 1));
			return;
		}
		if (input === "k" || key.upArrow) {
			setSelectedIndex((i) => Math.max(0, i - 1));
			return;
		}
		if (input === "J" || input === " " || key.pageDown) {
			const maxScroll = Math.max(0, readerLines.length - listHeight);
			setReaderScroll((s) =>
				Math.min(maxScroll, s + (input === " " || key.pageDown ? Math.max(5, listHeight - 3) : 3)),
			);
			return;
		}
		if (input === "K" || key.pageUp) {
			setReaderScroll((s) => Math.max(0, s - (key.pageUp ? Math.max(5, listHeight - 3) : 3)));
			return;
		}

		// View switching
		if (input === "1") {
			setMode("unread");
			setSelectedIndex(0);
			return;
		}
		if (input === "2") {
			setMode("all");
			setSelectedIndex(0);
			return;
		}
		if (input === "3") {
			setMode("starred");
			setSelectedIndex(0);
			return;
		}
		if (input === "4") {
			setMode("annotated");
			setSelectedIndex(0);
			return;
		}
		if (input === "d") {
			setMode("digests");
			setSelectedIndex(0);
			return;
		}
		if (input === "f") {
			setMode("feeds");
			setSelectedIndex(0);
			return;
		}
		if (input === "R") {
			reloadData();
			setStatusMsg("Reloaded local SQLite DB");
			return;
		}

		// Feed selection
		if (mode === "feeds" && key.return) {
			const chosen = feeds[selectedIndex];
			if (chosen) {
				setSelectedFeedId(chosen.id);
				setSelectedFeedTitle(chosen.title);
				setMode("all");
				setSelectedIndex(0);
				setStatusMsg(`Filtered feed: ${chosen.title}`);
			}
			return;
		}

		// Sync
		if (input === "r" && !busy) {
			setBusy(true);
			setStatusMsg("Syncing cloud + fetching feeds...");
			service
				.sync({ force: true })
				.then((summary) => {
					setStatusMsg(
						`Synced: +${summary.articlesInserted} articles, ${summary.newslettersIngested} newsletters, ${summary.feedErrors.length} err`,
					);
					reloadData();
				})
				.catch((err) => {
					setStatusMsg(`Sync error: ${err instanceof Error ? err.message : String(err)}`);
				})
				.finally(() => setBusy(false));
			return;
		}

		// Article actions
		if (selectedArticleCompact) {
			if (input === "m" || key.return) {
				const nextRead = key.return ? true : !selectedArticleCompact.isRead;
				service.markArticles([selectedArticleCompact.id], { isRead: nextRead });
				setStatusMsg(nextRead ? "Marked read" : "Marked unread");
				reloadData();
				return;
			}
			if (input === "s") {
				const nextStar = !selectedArticleCompact.isStarred;
				service.markArticles([selectedArticleCompact.id], { isStarred: nextStar });
				setStatusMsg(nextStar ? "Starred ★" : "Unstarred");
				reloadData();
				return;
			}
			if (input === "e") {
				service.markArticles([selectedArticleCompact.id], { isArchived: true, isRead: true });
				setStatusMsg("Archived");
				reloadData();
				return;
			}
			if (input === "g" && !busy) {
				setBusy(true);
				setStatusMsg("Extracting fulltext locally...");
				service
					.getArticle(selectedArticleCompact.id, { forceFulltext: true })
					.then((updated) => {
						if (updated) setCurrentArticle(updated);
						setStatusMsg(updated?.fulltextStatus === "fetched" ? "Fulltext extracted" : "Fulltext unavailable");
						reloadData();
					})
					.finally(() => setBusy(false));
			}
		}
	});

	// Render first-run friendly onboarding screen when DB has 0 feeds
	if (onboarding) {
		return (
			<Box flexDirection="column" height={termRows} justifyContent="center" alignItems="center" paddingX={2}>
				<Box
					flexDirection="column"
					borderStyle="round"
					borderColor="cyan"
					paddingX={3}
					paddingY={1}
					width={Math.min(termCols - 4, 76)}
				>
					<Text bold color="cyan">
						欢迎使用 rssctl v{APP_VERSION} · Local-First & Agent-First RSS 阅读器
					</Text>
					<Text dimColor>
						数据库位置：{stats.dbPath}
					</Text>
					{updateVersion && (
						<Text color="yellow">
							发现新版本 v{updateVersion}，退出后可运行 `rssctl upgrade` 一键升级
						</Text>
					)}
					<Text> </Text>
					<Text>检测到你还没有任何订阅源，请选择初始化方式：</Text>
					<Text> </Text>

					{ONBOARDING_OPTIONS.map((opt, idx) => {
						const active = idx === onboardingIndex && onboardingCustomUrl === null;
						return (
							<Box key={opt.key} flexDirection="column" marginBottom={1}>
								<Text inverse={active} bold={active} color={active ? "cyan" : "white"}>
									{active ? " ▸ " : "   "}
									{opt.label}
								</Text>
								<Text dimColor>
									{"     "}
									{opt.desc}
								</Text>
							</Box>
						);
					})}

					{onboardingCustomUrl !== null && (
						<Box borderStyle="single" borderColor="yellow" paddingX={1} marginTop={1}>
							<Text color="yellow">RSS URL: {onboardingCustomUrl}▌ (Enter 确认 / Esc 返回)</Text>
						</Box>
					)}

					{onboardingStatus && (
						<Box marginTop={1}>
							<Text color={busy ? "yellow" : "red"}>{onboardingStatus}</Text>
						</Box>
					)}

					<Box marginTop={1} justifyContent="space-between">
						<Text dimColor>↑/↓ 或 j/k 选择 · Enter 或 1/2/3 确认 · q 退出</Text>
						<Text dimColor>Agent 指南: rssctl skill</Text>
					</Box>
				</Box>
			</Box>
		);
	}

	// Windowed list slice
	const listOffset = Math.max(
		0,
		Math.min(selectedIndex - Math.floor(listHeight / 2), Math.max(0, activeListLength - listHeight)),
	);
	const visibleReaderLines = readerLines.slice(readerScroll, readerScroll + listHeight);

	const modeLabel =
		mode === "unread"
			? "Unread"
			: mode === "all"
				? "All"
				: mode === "starred"
					? "Starred"
					: mode === "annotated"
						? "Annotated"
						: mode === "digests"
							? "Digests"
							: "Feeds";

	return (
		<Box flexDirection="column" height={termRows}>
			{/* Header */}
			<Box justifyContent="space-between" borderStyle="single" borderColor="cyan" paddingX={1}>
				<Text bold color="cyan">
					rssctl v{APP_VERSION} · {modeLabel}
					{selectedFeedTitle ? ` · ${truncate(selectedFeedTitle, 24)}` : ""}
					{activeSearch ? ` · /${activeSearch}` : ""}
				</Text>
				<Box gap={2}>
					{updateVersion && <Text color="yellow">↑ v{updateVersion} (rssctl upgrade)</Text>}
					<Text dimColor>
						unread:{stats.unread} ★:{stats.starred} ai:{stats.annotated} digests:{stats.digests}
					</Text>
				</Box>
			</Box>

			{/* Main split */}
			<Box flexGrow={1} flexDirection="row">
				{/* Left Pane */}
				<Box width={leftWidth} flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
					{mode === "feeds" &&
						feeds.slice(listOffset, listOffset + listHeight).map((f, i) => {
							const realIdx = listOffset + i;
							const active = realIdx === selectedIndex;
							return (
								<Text key={f.id} inverse={active} color={f.unreadCount > 0 ? "white" : "gray"}>
									{truncate(`${f.unreadCount > 0 ? "●" : " "} [${f.unreadCount}] ${f.title}`, leftWidth - 4)}
								</Text>
							);
						})}

					{mode === "digests" &&
						digests.slice(listOffset, listOffset + listHeight).map((d, i) => {
							const realIdx = listOffset + i;
							const active = realIdx === selectedIndex;
							return (
								<Text key={d.id} inverse={active} color="yellow">
									{truncate(`${d.editionDate} ${d.title}`, leftWidth - 4)}
								</Text>
							);
						})}

					{mode !== "feeds" &&
						mode !== "digests" &&
						articles.slice(listOffset, listOffset + listHeight).map((a, i) => {
							const realIdx = listOffset + i;
							const active = realIdx === selectedIndex;
							const prefix = `${a.isRead ? " " : "●"}${a.isStarred ? "★" : " "}${a.score != null ? `[${a.score}]` : "   "} `;
							const title = a.titleZh || a.title;
							return (
								<Text key={a.id} inverse={active} bold={!a.isRead} color={a.isRead ? "gray" : "white"}>
									{truncate(`${prefix}${title}`, leftWidth - 4)}
								</Text>
							);
						})}

					{activeListLength === 0 && <Text dimColor>(empty · press a to add feed)</Text>}
				</Box>

				{/* Right Pane */}
				<Box flexGrow={1} flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
					{visibleReaderLines.map((line, idx) => {
						const isAgentHeader = line.startsWith("[Agent Annotation]") || line.startsWith("TL;DR:");
						const isHeading = line.startsWith("# ") || line.startsWith("## ") || line.startsWith("### ");
						return (
							<Text
								key={`${readerScroll + idx}`}
								color={isAgentHeader ? "cyan" : isHeading ? "yellow" : undefined}
								bold={isAgentHeader || isHeading}
							>
								{line || " "}
							</Text>
						);
					})}
				</Box>
			</Box>

			{/* Status & Keybindings Footer */}
			<Box justifyContent="space-between" paddingX={1}>
				{overlay === "search" ? (
					<Text color="yellow">Search (FTS5): /{promptInput}▌ (Enter to apply, Esc to cancel)</Text>
				) : overlay === "add-feed" ? (
					<Text color="yellow">Add RSS URL: {promptInput}▌ (Enter to subscribe, Esc to cancel)</Text>
				) : (
					<Text color={busy ? "yellow" : "green"}>{truncate(statusMsg, Math.floor(termCols * 0.42))}</Text>
				)}
				<Text dimColor>
					j/k:nav J/K:scroll m:read s:star e:arch g:full a:add r:sync 1-4/d/f:view /:find R:reload q:quit
				</Text>
			</Box>
		</Box>
	);
}
