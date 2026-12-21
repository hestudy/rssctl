import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RssService, resolveConfig, saveConfigFile } from "@rssctl/core";
import type { FulltextMode } from "@rssctl/shared";
import { Command } from "commander";
import {
	formatArticleMarkdown,
	formatArticlesMarkdown,
	formatDigestMarkdown,
	formatDigestsMarkdown,
	formatFeedsText,
	formatTimestamp,
	parseDurationOrDateToUnix,
} from "./output.js";
import { SKILL_MD } from "./skill-content.js";
import {
	APP_VERSION,
	type PackageManagerKind,
	checkForUpdate,
	detectPackageManager,
	executeUpgrade,
} from "./version.js";

export function loadBundledStarterOpml(): string {
	const starterUrl = new URL("../assets/starter-feeds.opml", import.meta.url);
	return readFileSync(starterUrl, "utf8");
}

function readInputFileOrStdin(pathOrDash: string): string {
	if (pathOrDash === "-") {
		return readFileSync(0, "utf8");
	}
	return readFileSync(pathOrDash, "utf8");
}

function createServiceFromProgram(program: Command): RssService {
	const opts = program.opts<{ db?: string; config?: string }>();
	return new RssService({ dbPath: opts.db, configPath: opts.config });
}

function isJson(program: Command, cmdOpts?: { json?: boolean }): boolean {
	return Boolean(cmdOpts?.json || program.opts<{ json?: boolean }>().json);
}

function printJson(data: unknown): void {
	process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
const program = new Command();

program
	.name("rssctl")
	.description("Local-first, Agent-first RSS & Newsletter CLI + TUI reader with optional minimal Cloudflare sync.")
	.version(APP_VERSION)
	.option("--db <path>", "Override SQLite database path (or RSSCTL_DB)")
	.option("--config <path>", "Override config file path (or RSSCTL_CONFIG)")
	.option("--json", "Output structured JSON (recommended for agents)")
	.action(async () => {
		if (!process.stdin.isTTY || !process.stdout.isTTY || isJson(program)) {
			program.outputHelp();
			return;
		}
		const svc = createServiceFromProgram(program);
		const { runTui } = await import("./tui/run.js");
		await runTui(svc, { starterOpmlLoader: loadBundledStarterOpml });
	})
	.addHelpText(
		"after",
		`
Quick Start:
  rssctl               Launch interactive TUI (with first-run onboarding if empty)
  rssctl upgrade       Check and upgrade to the latest version from npm

Agent Quickstart (zero config):
  1. rssctl sync --json
  2. rssctl list --unread --since 24h --min-words 300 --dedup --json
  3. rssctl read <id-prefix> --full --max-chars 12000 --json
  4. rssctl annotate <id-prefix> --score 5 --tags ai,sys --tldr "..." --summary-file -
  5. rssctl digest save --title "Daily Brief" --file -

For full Agent workflow & scoring rubric (read-only stdout):
  rssctl skill
`,
	);

// ---------------- init ----------------
program
	.command("init")
	.description("Initialize local SQLite database (optionally import bundled starter feeds)")
	.option("--starter", "Import bundled starter-feeds.opml subscriptions")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			let imported = 0;
			let skipped = 0;
			let foldersCreated = 0;
			if (cmdOpts.starter) {
				const xml = loadBundledStarterOpml();
				const res = svc.importOpml(xml);
				imported = res.imported;
				skipped = res.skipped;
				foldersCreated = res.foldersCreated;
			}
			const stats = svc.getStats();
			if (isJson(program)) {
				printJson({
					ok: true,
					dbPath: stats.dbPath,
					starterImported: Boolean(cmdOpts.starter),
					imported,
					skipped,
					foldersCreated,
					feeds: stats.feeds,
				});
			} else {
				console.log(`Initialized database at ${stats.dbPath}`);
				if (cmdOpts.starter) {
					console.log(
						`Imported ${imported} starter feeds (${skipped} already existed, ${foldersCreated} folders created).`,
					);
				}
				console.log("Next: run `rssctl sync --local-only` to fetch feeds, or `rssctl tui` to browse.");
			}
		} finally {
			svc.close();
		}
	});

// ---------------- skill ----------------
program
	.command("skill")
	.description("Print embedded Agent SKILL.md to stdout (read-only), or write to an explicit directory")
	.option("--write <dir>", "Write SKILL.md into <dir>/SKILL.md (never modifies directories unless specified)")
	.action((cmdOpts) => {
		if (cmdOpts.write) {
			const targetDir = resolve(cmdOpts.write);
			const targetFile = join(targetDir, "SKILL.md");
			mkdirSync(targetDir, { recursive: true });
			writeFileSync(targetFile, SKILL_MD, "utf8");
			if (isJson(program)) {
				printJson({ ok: true, path: targetFile });
			} else {
				console.log(`Wrote Agent skill to ${targetFile}`);
			}
			return;
		}
		if (isJson(program)) {
			printJson({ name: "rssctl", content: SKILL_MD });
		} else {
			process.stdout.write(SKILL_MD);
		}
	});

// ---------------- status ----------------
program
	.command("status")
	.description("Show database stats and cloud sync status")
	.action(() => {
		const svc = createServiceFromProgram(program);
		try {
			const stats = svc.getStats();
			if (isJson(program)) {
				printJson(stats);
			} else {
				console.log(`DB:       ${stats.dbPath}`);
				console.log(
					`Sync:     ${stats.syncConfigured ? `${stats.syncUrl} (cursor=${stats.lastSyncCursor}, last=${formatTimestamp(stats.lastSyncAt)})` : "not configured (local-only)"}`,
				);
				console.log(`Feeds:    ${stats.feeds} feeds across ${stats.folders} folders`);
				console.log(
					`Articles: ${stats.articlesTotal} total | ${stats.unread} unread | ${stats.starred} starred | ${stats.annotated} annotated`,
				);
				console.log(`Digests:  ${stats.digests}`);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- config ----------------
const configCmd = program.command("config").description("Inspect or update local configuration");

configCmd
	.command("show")
	.description("Show resolved configuration")
	.action(() => {
		const opts = program.opts<{ db?: string; config?: string }>();
		const cfg = resolveConfig({ dbPath: opts.db, configPath: opts.config });
		const safe = {
			...cfg,
			syncToken: cfg.syncToken ? `${cfg.syncToken.slice(0, 4)}***` : null,
		};
		if (isJson(program)) {
			printJson(safe);
		} else {
			console.log(JSON.stringify(safe, null, 2));
		}
	});

configCmd
	.command("set")
	.description("Update local config (~/.config/rssctl/config.json)")
	.option("--sync-url <url>", "Cloudflare Sync Worker URL (empty string clears)")
	.option("--sync-token <token>", "Cloudflare Sync Worker Bearer token (empty string clears)")
	.option("--db-path <path>", "Default SQLite database path")
	.option("--concurrency <n>", "Parallel local feed fetch concurrency (1-64)")
	.option("--fulltext-mode <mode>", "Default fulltext mode: auto | always | off")
	.action((cmdOpts) => {
		const globalOpts = program.opts<{ config?: string }>();
		const patch: Record<string, unknown> = {};
		if (cmdOpts.syncUrl !== undefined) patch.syncUrl = cmdOpts.syncUrl;
		if (cmdOpts.syncToken !== undefined) patch.syncToken = cmdOpts.syncToken;
		if (cmdOpts.dbPath !== undefined) patch.dbPath = cmdOpts.dbPath;
		if (cmdOpts.concurrency !== undefined) patch.concurrency = Number.parseInt(cmdOpts.concurrency, 10);
		if (cmdOpts.fulltextMode !== undefined) patch.defaultFulltextMode = cmdOpts.fulltextMode;

		const saved = saveConfigFile(patch, globalOpts.config);
		if (isJson(program)) {
			printJson({ ok: true, config: { ...saved, syncToken: saved.syncToken ? "***" : undefined } });
		} else {
			console.log("Configuration updated.");
		}
	});

// ---------------- sync ----------------
program
	.command("sync")
	.description("Sync with Cloudflare (subscriptions, states, email inbox) and fetch RSS feeds locally")
	.option("--cloud-only", "Only sync with Cloudflare, skip local RSS fetching")
	.option("--local-only", "Only fetch RSS locally, skip Cloudflare sync")
	.option("--force", "Force fetch feeds even if interval has not elapsed")
	.option("--fulltext", "Attempt local Readability fulltext extraction for new items")
	.option("--feed <idOrUrl>", "Only fetch a single feed")
	.option("--folder <name>", "Only fetch feeds in a folder")
	.action(async (cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const summary = await svc.sync({
				skipCloud: Boolean(cmdOpts.localOnly),
				skipFetch: Boolean(cmdOpts.cloudOnly),
				force: Boolean(cmdOpts.force),
				fulltext: Boolean(cmdOpts.fulltext),
				feedId: cmdOpts.feed,
				folder: cmdOpts.folder,
			});
			if (isJson(program)) {
				printJson(summary);
			} else {
				if (summary.cloudSynced) {
					console.log(
						`Cloud sync: pulled(folders=${summary.cloudPull?.folders ?? 0}, feeds=${summary.cloudPull?.feeds ?? 0}, states=${summary.cloudPull?.states ?? 0}) pushed(folders=${summary.cloudPush?.folders ?? 0}, feeds=${summary.cloudPush?.feeds ?? 0}, states=${summary.cloudPush?.states ?? 0}) newsletters=${summary.newslettersIngested}`,
					);
				}
				console.log(
					`Local fetch: ${summary.feedsFetched} feeds checked, ${summary.articlesInserted} new articles, ${summary.feedErrors.length} errors`,
				);
				for (const e of summary.feedErrors) {
					console.error(`  [ERR] ${e.title}: ${e.error}`);
				}
			}
		} finally {
			svc.close();
		}
	});

// ---------------- feed ----------------
const feedCmd = program.command("feed").description("Manage RSS/Newsletter subscriptions");

feedCmd
	.command("list")
	.description("List subscribed feeds")
	.option("--folder <name>", "Filter by folder")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const feeds = svc.listFeeds({ folder: cmdOpts.folder });
			if (isJson(program)) {
				printJson({ count: feeds.length, feeds });
			} else {
				console.log(formatFeedsText(feeds));
			}
		} finally {
			svc.close();
		}
	});

feedCmd
	.command("add <url>")
	.description("Subscribe to an RSS/Atom/JSON feed")
	.option("--title <title>", "Custom feed title")
	.option("--folder <name>", "Folder name")
	.option("--fulltext <mode>", "Fulltext mode: auto | always | off")
	.option("--no-fetch", "Do not fetch articles immediately")
	.action(async (url: string, cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const res = await svc.addFeed({
				url,
				title: cmdOpts.title,
				folder: cmdOpts.folder,
				fulltextMode: cmdOpts.fulltext as FulltextMode | undefined,
				fetchNow: cmdOpts.fetch !== false,
			});
			if (isJson(program)) {
				printJson(res);
			} else {
				console.log(`Added feed: ${res.feed.title} (${res.feed.id})`);
				if (res.fetchResult) {
					console.log(
						`Initial fetch: ${res.fetchResult.status} (+${res.fetchResult.inserted} articles${res.fetchResult.error ? `, error: ${res.fetchResult.error}` : ""})`,
					);
				}
			}
		} finally {
			svc.close();
		}
	});

feedCmd
	.command("remove <idOrUrl>")
	.description("Unsubscribe from a feed")
	.action((idOrUrl: string) => {
		const svc = createServiceFromProgram(program);
		try {
			const res = svc.removeFeed(idOrUrl);
			if (isJson(program)) {
				printJson(res);
			} else if (res.removed) {
				console.log(`Removed feed ${res.feedId}`);
			} else {
				console.error(`Feed not found: ${idOrUrl}`);
				process.exitCode = 1;
			}
		} finally {
			svc.close();
		}
	});

feedCmd
	.command("import <opmlFile>")
	.description("Import feeds from an OPML 2.0 file")
	.action((opmlFile: string) => {
		const svc = createServiceFromProgram(program);
		try {
			const xml = readInputFileOrStdin(opmlFile);
			const res = svc.importOpml(xml);
			if (isJson(program)) {
				printJson(res);
			} else {
				console.log(
					`Imported ${res.imported} feeds (${res.skipped} already existed, ${res.foldersCreated} folders created).`,
				);
			}
		} finally {
			svc.close();
		}
	});

feedCmd
	.command("export [opmlFile]")
	.description("Export feeds as OPML 2.0 (stdout if no file specified)")
	.action((opmlFile?: string) => {
		const svc = createServiceFromProgram(program);
		try {
			const xml = svc.exportOpml();
			if (opmlFile) {
				writeFileSync(opmlFile, xml, "utf8");
				if (isJson(program)) printJson({ ok: true, file: opmlFile });
				else console.log(`Exported OPML to ${opmlFile}`);
			} else {
				process.stdout.write(`${xml}\n`);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- list ----------------
program
	.command("list")
	.description("List articles with agent-friendly filters and compact output")
	.option("--unread", "Only unread articles")
	.option("--read", "Only read articles")
	.option("--starred", "Only starred articles")
	.option("--archived", "Only archived articles")
	.option("--annotated", "Only annotated articles")
	.option("--unannotated", "Only unannotated articles")
	.option("--feed <idOrUrl>", "Filter by feed ID or URL")
	.option("--folder <name>", "Filter by folder name")
	.option("--tag <tag>", "Filter by tag")
	.option("--min-score <n>", "Minimum score (1-5)")
	.option("--min-words <n>", "Minimum effective word count (skip short news blurbs)")
	.option("--exclude-feed <csv>", "Comma-separated feed titles/IDs/URLs to exclude (e.g. 'V2EX,36氪,IT之家')")
	.option("--dedup", "Lightweight title/URL deduplication across cross-posted feeds")
	.option("--since <expr>", "Time window (e.g. 24h, 7d, 2026-12-20)")
	.option("--sort <mode>", "Sort order: latest | score", "latest")
	.option("--limit <n>", "Max items (1-200)", "30")
	.option("--offset <n>", "Pagination offset", "0")
	.option("--compact", "Single-line compact Markdown list (minimal tokens)")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const unread = cmdOpts.unread ? true : cmdOpts.read ? false : undefined;
			const excludeFeeds =
				typeof cmdOpts.excludeFeed === "string"
					? cmdOpts.excludeFeed
							.split(",")
							.map((s: string) => s.trim())
							.filter(Boolean)
					: undefined;
			const articles = svc.listArticles({
				unread,
				starred: cmdOpts.starred ? true : undefined,
				archived: cmdOpts.archived ? true : undefined,
				annotated: cmdOpts.annotated ? true : undefined,
				unannotated: cmdOpts.unannotated ? true : undefined,
				feedId: cmdOpts.feed,
				folder: cmdOpts.folder,
				tag: cmdOpts.tag,
				minScore: cmdOpts.minScore ? Number.parseInt(cmdOpts.minScore, 10) : undefined,
				minWords: cmdOpts.minWords ? Number.parseInt(cmdOpts.minWords, 10) : undefined,
				excludeFeeds,
				dedup: Boolean(cmdOpts.dedup),
				since: cmdOpts.since ? parseDurationOrDateToUnix(cmdOpts.since) : undefined,
				sort: cmdOpts.sort === "score" ? "score" : "latest",
				limit: Number.parseInt(cmdOpts.limit, 10) || 30,
				offset: Number.parseInt(cmdOpts.offset, 10) || 0,
			});

			if (isJson(program)) {
				printJson({ count: articles.length, articles });
			} else {
				console.log(formatArticlesMarkdown(articles, Boolean(cmdOpts.compact)));
			}
		} finally {
			svc.close();
		}
	});

// ---------------- read ----------------
program
	.command("read <id>")
	.description("Read an article in clean Markdown or JSON (supports ID prefix)")
	.option("--full", "Extract fulltext locally via Readability if not yet fetched")
	.option("--force-fulltext", "Force re-fetching fulltext from origin URL")
	.option("--max-chars <n>", "Budget content length for LLM context windows")
	.option("--mark-read", "Mark the article as read")
	.action(async (id: string, cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const article = await svc.getArticle(id, {
				fetchFulltext: Boolean(cmdOpts.full),
				forceFulltext: Boolean(cmdOpts.forceFulltext),
				maxChars: cmdOpts.maxChars ? Number.parseInt(cmdOpts.maxChars, 10) : undefined,
			});
			if (!article) {
				console.error(`Article not found: ${id}`);
				process.exitCode = 1;
				return;
			}
			if (cmdOpts.markRead && !article.isRead) {
				svc.markArticles([article.id], { isRead: true });
				article.isRead = true;
			}
			if (isJson(program)) {
				printJson(article);
			} else {
				console.log(formatArticleMarkdown(article));
			}
		} finally {
			svc.close();
		}
	});

// ---------------- search ----------------
program
	.command("search <query>")
	.description("Full-text search across articles, summaries, and tags (SQLite FTS5)")
	.option("--unread", "Only unread")
	.option("--starred", "Only starred")
	.option("--feed <idOrUrl>", "Filter by feed")
	.option("--folder <name>", "Filter by folder")
	.option("--limit <n>", "Max results", "20")
	.option("--compact", "Compact single-line output")
	.action((query: string, cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const articles = svc.searchArticles(query, {
				unread: cmdOpts.unread ? true : undefined,
				starred: cmdOpts.starred ? true : undefined,
				feedId: cmdOpts.feed,
				folder: cmdOpts.folder,
				limit: Number.parseInt(cmdOpts.limit, 10) || 20,
			});
			if (isJson(program)) {
				printJson({ count: articles.length, articles });
			} else {
				console.log(formatArticlesMarkdown(articles, Boolean(cmdOpts.compact)));
			}
		} finally {
			svc.close();
		}
	});

// ---------------- mark / mark-all-read ----------------
program
	.command("mark <ids...>")
	.description("Mark one or more articles as read/unread, starred/unstarred, or archived")
	.option("--read", "Mark as read")
	.option("--unread", "Mark as unread")
	.option("--star", "Mark as starred")
	.option("--unstar", "Remove star")
	.option("--archive", "Archive article")
	.option("--unarchive", "Unarchive article")
	.action((ids: string[], cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const res = svc.markArticles(ids, {
				isRead: cmdOpts.read ? true : cmdOpts.unread ? false : undefined,
				isStarred: cmdOpts.star ? true : cmdOpts.unstar ? false : undefined,
				isArchived: cmdOpts.archive ? true : cmdOpts.unarchive ? false : undefined,
			});
			if (isJson(program)) {
				printJson(res);
			} else {
				console.log(`Updated ${res.updated} article(s).`);
			}
		} finally {
			svc.close();
		}
	});

program
	.command("mark-all-read")
	.description("Mark matching unread articles as read")
	.option("--feed <id>", "Limit to feed ID")
	.option("--folder <name>", "Limit to folder name")
	.option("--before <expr>", "Only articles published before duration/date")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const res = svc.markAllRead({
				feedId: cmdOpts.feed,
				folder: cmdOpts.folder,
				before: cmdOpts.before ? parseDurationOrDateToUnix(cmdOpts.before) : undefined,
			});
			if (isJson(program)) {
				printJson(res);
			} else {
				console.log(`Marked ${res.updated} article(s) as read.`);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- annotate ----------------
program
	.command("annotate <id>")
	.description("Write back agent-generated TL;DR, summary, score (1-5), tags, or notes")
	.option("--tldr <text>", "One-sentence TL;DR")
	.option("--summary <text>", "Markdown summary")
	.option("--summary-file <path>", "Read summary from file (use '-' for stdin)")
	.option("--score <n>", "Quality/relevance score 1-5")
	.option("--tags <csv>", "Comma-separated tags")
	.option("--title-zh <text>", "Chinese title translation")
	.option("--notes <text>", "Additional notes")
	.option("--by <agent>", "Annotator identifier", "agent")
	.action(async (id: string, cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const summary = cmdOpts.summaryFile ? readInputFileOrStdin(cmdOpts.summaryFile) : cmdOpts.summary;
			const tags =
				typeof cmdOpts.tags === "string"
					? cmdOpts.tags
							.split(",")
							.map((t: string) => t.trim())
							.filter(Boolean)
					: undefined;
			const updated = await svc.annotateArticle(id, {
				tldr: cmdOpts.tldr,
				summary,
				score: cmdOpts.score !== undefined ? Number.parseInt(cmdOpts.score, 10) : undefined,
				tags,
				titleZh: cmdOpts.titleZh,
				notes: cmdOpts.notes,
				annotatedBy: cmdOpts.by,
			});
			if (isJson(program)) {
				printJson({ id: updated.id, title: updated.title, annotation: updated.annotation });
			} else {
				console.log(`Annotated ${updated.id} (score=${updated.annotation.score ?? "-"}, tags=${updated.annotation.tags.join(",")})`);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- digest ----------------
const digestCmd = program.command("digest").description("Manage agent-authored digests");

digestCmd
	.command("list")
	.description("List saved digests")
	.option("--kind <kind>", "Filter by kind (daily, weekly, topic)")
	.option("--limit <n>", "Max digests", "20")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const digests = svc.listDigests({
				kind: cmdOpts.kind,
				limit: Number.parseInt(cmdOpts.limit, 10) || 20,
			});
			if (isJson(program)) {
				printJson({ count: digests.length, digests });
			} else {
				console.log(formatDigestsMarkdown(digests));
			}
		} finally {
			svc.close();
		}
	});

digestCmd
	.command("show <id>")
	.description("Show a saved digest")
	.action((id: string) => {
		const svc = createServiceFromProgram(program);
		try {
			const digest = svc.getDigest(id);
			if (!digest) {
				console.error(`Digest not found: ${id}`);
				process.exitCode = 1;
				return;
			}
			if (isJson(program)) {
				printJson(digest);
			} else {
				console.log(formatDigestMarkdown(digest));
			}
		} finally {
			svc.close();
		}
	});

digestCmd
	.command("save")
	.description("Save an agent-authored Markdown digest")
	.requiredOption("--title <title>", "Digest title")
	.option("--id <id>", "Update an existing digest ID")
	.option("--date <YYYY-MM-DD>", "Edition date (defaults to today)")
	.option("--kind <kind>", "Digest kind: daily | weekly | topic", "daily")
	.option("--content <md>", "Markdown body")
	.option("--file <path>", "Read Markdown body from file (use '-' for stdin)")
	.option("--articles <csv>", "Comma-separated referenced article IDs")
	.option("--by <agent>", "Author identifier", "agent")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const contentMd = cmdOpts.file ? readInputFileOrStdin(cmdOpts.file) : cmdOpts.content;
			if (!contentMd || !contentMd.trim()) {
				throw new Error("Provide digest Markdown via --content <md> or --file <path|->.");
			}
			const articleIds =
				typeof cmdOpts.articles === "string"
					? cmdOpts.articles
							.split(",")
							.map((s: string) => s.trim())
							.filter(Boolean)
					: [];
			const saved = svc.saveDigest({
				id: cmdOpts.id,
				title: cmdOpts.title,
				editionDate: cmdOpts.date,
				kind: cmdOpts.kind,
				contentMd,
				articleIds,
				createdBy: cmdOpts.by,
			});
			if (isJson(program)) {
				printJson(saved);
			} else {
				console.log(`Saved digest "${saved.title}" (${saved.id})`);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- prune ----------------
program
	.command("prune")
	.description("Compact local SQLite database, strip legacy HTML blobs, and optionally prune old read articles")
	.option("--older-than <expr>", "Delete old articles published before duration/date (e.g. 90d)")
	.option("--include-unread", "Also delete unread articles matching --older-than")
	.option("--include-starred", "Also delete starred articles matching --older-than")
	.option("--include-annotated", "Also delete agent-annotated articles matching --older-than")
	.option("--no-vacuum", "Skip SQLite VACUUM")
	.action((cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const res = svc.prune({
				olderThanUnix: cmdOpts.olderThan ? parseDurationOrDateToUnix(cmdOpts.olderThan) : undefined,
				includeUnread: Boolean(cmdOpts.includeUnread),
				includeStarred: Boolean(cmdOpts.includeStarred),
				includeAnnotated: Boolean(cmdOpts.includeAnnotated),
				vacuum: cmdOpts.vacuum !== false,
			});
			if (isJson(program)) {
				printJson(res);
			} else {
				const beforeMb = (res.dbSizeBeforeBytes / 1048576).toFixed(2);
				const afterMb = (res.dbSizeAfterBytes / 1048576).toFixed(2);
				console.log(
					`Pruned: stripped HTML from ${res.strippedHtmlRows} rows, deleted ${res.deletedArticles} articles, DB ${beforeMb} MB -> ${afterMb} MB`,
				);
			}
		} finally {
			svc.close();
		}
	});

// ---------------- upgrade ----------------
program
	.command("upgrade")
	.alias("update")
	.description("Check for updates and upgrade rssctl to the latest npm release")
	.option("--check", "Only check if a newer version is available without installing")
	.option("--manager <pm>", "Package manager to use: npm | pnpm | bun (auto-detected by default)")
	.option("--target <version>", "Target version or dist-tag", "latest")
	.option("--force", "Reinstall even if already on the latest version")
	.action(async (cmdOpts) => {
		const svc = createServiceFromProgram(program);
		try {
			const check = await checkForUpdate(svc, { force: true, timeoutMs: 8000 });
			const rawPm = typeof cmdOpts.manager === "string" ? cmdOpts.manager.trim().toLowerCase() : "";
			const manager: PackageManagerKind =
				rawPm === "pnpm" || rawPm === "bun" || rawPm === "npm" ? rawPm : detectPackageManager();

			if (cmdOpts.check) {
				if (isJson(program)) {
					printJson({ ...check, manager });
				} else if (!check.latestVersion) {
					console.log(`Current version: v${check.currentVersion} (unable to reach npm registry)`);
				} else if (check.updateAvailable) {
					console.log(
						`Update available: v${check.currentVersion} -> v${check.latestVersion}\nRun \`rssctl upgrade\` to install.`,
					);
				} else {
					console.log(`rssctl is already up to date (v${check.currentVersion}).`);
				}
				return;
			}

			const target = String(cmdOpts.target || "latest");
			if (!cmdOpts.force && target === "latest" && check.latestVersion && !check.updateAvailable) {
				if (isJson(program)) {
					printJson({ ok: true, upgraded: false, ...check, manager });
				} else {
					console.log(`rssctl is already up to date (v${check.currentVersion}). Use --force to reinstall.`);
				}
				return;
			}

			if (!isJson(program)) {
				console.log(
					`Upgrading rssctl (${check.currentVersion} -> ${target === "latest" && check.latestVersion ? check.latestVersion : target}) via ${manager}...`,
				);
			}
			const result = executeUpgrade(manager, target, { quiet: isJson(program) });
			if (isJson(program)) {
				printJson({ ...result, currentVersion: check.currentVersion, latestVersion: check.latestVersion, manager });
			} else if (result.ok) {
				console.log(`Successfully upgraded rssctl (${result.command}).`);
			} else {
				console.error(`Upgrade failed (${result.command}): ${result.error || "unknown error"}`);
				process.exitCode = result.exitCode || 1;
			}
		} finally {
			svc.close();
		}
	});

// ---------------- tui ----------------
program
	.command("tui")
	.description("Launch interactive terminal UI reader")
	.action(async () => {
		const svc = createServiceFromProgram(program);
		const { runTui } = await import("./tui/run.js");
		await runTui(svc, { starterOpmlLoader: loadBundledStarterOpml });
	});

	try {
		await program.parseAsync(argv);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (program.opts<{ json?: boolean }>().json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
		} else {
			console.error(`Error: ${msg}`);
		}
		process.exit(1);
	}
}
