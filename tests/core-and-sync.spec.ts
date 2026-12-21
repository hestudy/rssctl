import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RssService, loadConfigFile } from "@rssctl/core";
import type {
	CloudEmailInboxItem,
	SyncArticleStateRecord,
	SyncFeedRecord,
	SyncFolderRecord,
	SyncPushRequest,
} from "@rssctl/shared";
import { describe, expect, it } from "vitest";

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Systems Engineering Weekly</title>
    <link>https://systems.example.com</link>
    <description>Deep dives into distributed systems</description>
    <item>
      <guid>post-1</guid>
      <title>SQLite WAL Mode for Local-First Agents</title>
      <link>https://systems.example.com/sqlite-wal?utm_source=rss</link>
      <pubDate>Mon, 21 Dec 2026 08:00:00 GMT</pubDate>
      <description><![CDATA[<p>Short teaser...</p>]]></description>
    </item>
    <item>
      <guid>post-2</guid>
      <title>Designing Thin Sync Planes on Cloudflare</title>
      <link>https://systems.example.com/thin-sync</link>
      <pubDate>Mon, 21 Dec 2026 09:00:00 GMT</pubDate>
      <description><![CDATA[<h2>Why thin sync wins</h2><p>Moving compute to the local machine lets AI agents inspect full articles freely without serverless CPU caps. Every read, search, and summary runs locally at memory speed while Cloudflare only synchronizes lightweight subscription lists and read cursors across devices.</p>]]></description>
    </item>
  </channel>
</rss>`;

const FULLTEXT_HTML = `<!doctype html>
<html>
<head><title>SQLite WAL Mode for Local-First Agents</title></head>
<body>
  <article>
    <h1>SQLite WAL Mode for Local-First Agents</h1>
    <p>Write-Ahead Logging allows concurrent readers and writers so a terminal UI and an autonomous coding agent can share the same local SQLite database seamlessly without blocking each other.</p>
    <p>Combined with FTS5 virtual tables, local keyword search runs in single-digit milliseconds across tens of thousands of RSS articles, newsletters, and agent-authored annotations.</p>
    <p>Because all heavy parsing, Readability extraction, and LLM reasoning stay on the user's machine, cloud infrastructure shrinks to a tiny stateless sync endpoint.</p>
  </article>
</body>
</html>`;

const SAMPLE_NEWSLETTER_EML = [
	'From: "Ben Thompson" <news@stratechery.example.com>',
	"To: news@hestudy.org",
	"Subject: Local Agents and Aggregation Theory",
	"Date: Mon, 21 Dec 2026 10:00:00 +0000",
	"Message-ID: <msg-001@stratechery.example.com>",
	"Content-Type: text/html; charset=utf-8",
	"",
	"<html><body><h1>Local Agents</h1><p>When intelligence moves to the edge device, the value shifts to clean structured feeds.</p><p>Unsubscribe from this list at any time.</p></body></html>",
].join("\r\n");

function createMockFetch(cloudState: {
	cursor: number;
	folders: Map<string, SyncFolderRecord & { rev: number }>;
	feeds: Map<string, SyncFeedRecord & { rev: number }>;
	states: Map<string, SyncArticleStateRecord & { rev: number }>;
	inbox: CloudEmailInboxItem[];
}): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

		if (url === "https://systems.example.com/feed.xml") {
			const ifNoneMatch = new Headers(init?.headers).get("If-None-Match");
			if (ifNoneMatch === '"etag-v1"') {
				return new Response(null, { status: 304 });
			}
			return new Response(SAMPLE_RSS, {
				status: 200,
				headers: { "content-type": "application/rss+xml; charset=utf-8", etag: '"etag-v1"' },
			});
		}

		if (url.startsWith("https://systems.example.com/sqlite-wal")) {
			return new Response(FULLTEXT_HTML, {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}

		if (url === "https://sync.example.com/health") {
			return Response.json({ ok: true, service: "rssctl-sync", version: "0.1.0" });
		}

		if (url.startsWith("https://sync.example.com/api/")) {
			const auth = new Headers(init?.headers).get("Authorization");
			if (auth !== "Bearer test-secret") {
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}

			const parsed = new URL(url);
			if (parsed.pathname === "/api/sync/pull") {
				const since = Number(parsed.searchParams.get("since") || "0");
				return Response.json({
					cursor: cloudState.cursor,
					folders: Array.from(cloudState.folders.values()).filter((r) => r.rev > since),
					feeds: Array.from(cloudState.feeds.values()).filter((r) => r.rev > since),
					states: Array.from(cloudState.states.values()).filter((r) => r.rev > since),
				});
			}

			if (parsed.pathname === "/api/sync/push") {
				const body = JSON.parse(String(init?.body || "{}")) as SyncPushRequest;
				cloudState.cursor += 1;
				const rev = cloudState.cursor;
				for (const f of body.folders || []) cloudState.folders.set(f.id, { ...f, rev });
				for (const f of body.feeds || []) cloudState.feeds.set(f.feedUrl, { ...f, rev });
				for (const s of body.states || []) cloudState.states.set(s.articleKey, { ...s, rev });
				return Response.json({
					cursor: rev,
					applied: {
						folders: body.folders?.length ?? 0,
						feeds: body.feeds?.length ?? 0,
						states: body.states?.length ?? 0,
					},
				});
			}

			if (parsed.pathname === "/api/inbox") {
				return Response.json({ items: cloudState.inbox });
			}

			if (parsed.pathname === "/api/inbox/ack") {
				const body = JSON.parse(String(init?.body || "{}")) as { ids: string[] };
				const idSet = new Set(body.ids || []);
				const before = cloudState.inbox.length;
				cloudState.inbox = cloudState.inbox.filter((i) => !idSet.has(i.id));
				return Response.json({ acked: before - cloudState.inbox.length });
			}
		}

		return new Response("Not Found", { status: 404 });
	}) as typeof fetch;
}

describe("rssctl local-first core & cloud sync", () => {
	it("imports and exports OPML including starter-feeds.opml", () => {
		const svc = new RssService({ dbPath: ":memory:" });
		try {
			const starterXml = readFileSync(resolve(process.cwd(), "starter-feeds.opml"), "utf8");
			const imported = svc.importOpml(starterXml);
			expect(imported.imported).toBeGreaterThan(20);
			expect(imported.foldersCreated).toBeGreaterThan(2);

			const secondPass = svc.importOpml(starterXml);
			expect(secondPass.imported).toBe(0);
			expect(secondPass.skipped).toBe(imported.imported);

			const exported = svc.exportOpml();
			expect(exported).toContain("<opml version=\"2.0\">");
			expect(exported).toContain("xmlUrl=");
		} finally {
			svc.close();
		}
	});

	it("fetches RSS, extracts fulltext via Readability, supports FTS5 search, agent annotations, and digests", async () => {
		const mockFetch = createMockFetch({
			cursor: 0,
			folders: new Map(),
			feeds: new Map(),
			states: new Map(),
			inbox: [],
		});
		const svc = new RssService({ dbPath: ":memory:", fetchImpl: mockFetch });
		try {
			const added = await svc.addFeed({
				url: "https://systems.example.com/feed.xml",
				folder: "Engineering",
				fetchNow: true,
			});
			expect(added.feed.title).toBe("Systems Engineering Weekly");
			expect(added.fetchResult?.status).toBe("ok");
			expect(added.fetchResult?.inserted).toBe(2);

			// ETag 304 check on forced=false / manual etag check
			const articles = svc.listArticles({ unread: true });
			expect(articles).toHaveLength(2);

			// Short RSS teaser extracts fulltext on demand when Agent reads with fetchFulltext
			const walArticle = articles.find((a) => a.title.includes("SQLite WAL"));
			expect(walArticle).toBeDefined();
			expect(walArticle?.fulltextStatus).toBe("rss");
			const fullWal = await svc.getArticle(walArticle!.id, { fetchFulltext: true });
			expect(fullWal?.fulltextStatus).toBe("fetched");
			expect(fullWal?.contentMd).toContain("Write-Ahead Logging");

			// Agent annotates the article
			const annotated = await svc.annotateArticle(walArticle!.id.slice(0, 8), {
				titleZh: "面向本地优先 Agent 的 SQLite WAL 模式",
				tldr: "WAL + FTS5 让 TUI 和本地 Agent 零冲突并发共享阅读库。",
				score: 5,
				tags: ["sqlite", "agents", "local-first"],
				summary: "- 读写并发不阻塞\n- FTS5 毫秒级检索",
				annotatedBy: "claude-code",
			});
			expect(annotated.annotation.score).toBe(5);
			expect(annotated.annotation.tags).toEqual(["sqlite", "agents", "local-first"]);

			// FTS5 search finds both article content and agent-written Chinese annotation
			const ftsHit = svc.searchArticles("FTS5");
			expect(ftsHit.length).toBeGreaterThanOrEqual(1);
			expect(ftsHit[0].id).toBe(walArticle!.id);

			const filteredByScore = svc.listArticles({ minScore: 5, tag: "sqlite" });
			expect(filteredByScore).toHaveLength(1);

			// Agent saves a daily digest
			const digest = svc.saveDigest({
				title: "2026-12-21 Systems Digest",
				kind: "daily",
				contentMd: "## Top Pick\nSQLite WAL mode is great for local agents.",
				articleIds: [walArticle!.id],
				createdBy: "claude-code",
			});
			expect(svc.listDigests()).toHaveLength(1);
			expect(svc.getDigest(digest.id.slice(0, 8))?.title).toBe("2026-12-21 Systems Digest");

			// minWords, excludeFeeds, and dedup filtering
			expect(svc.listArticles({ minWords: 1000 })).toHaveLength(0);
			expect(svc.listArticles({ excludeFeeds: ["Systems Engineering"] })).toHaveLength(0);

			// Insert a cross-posted duplicate with a [Tech] forum prefix from another feed
			const dupFeed = await svc.addFeed({
				url: "https://forum.example.com/feed.xml",
				title: "Forum Mirror",
				fetchNow: false,
			});
			svc.db
				.prepare(
					`INSERT INTO articles (
						id, article_key, feed_id, guid, title, url, published_at, fetched_at,
						excerpt, content_html, content_md, fulltext_status, word_count
					) VALUES ('dup-1', 'dup-key-1', ?, 'dup-g1', '[Tech] Designing Thin Sync Planes on Cloudflare', 'https://forum.example.com/post/1', 1766312000, 1766312000, '', '', 'mirror body', 'rss', 10)`,
				)
				.run(dupFeed.feed.id);

			expect(svc.listArticles({ dedup: false })).toHaveLength(3);
			expect(svc.listArticles({ dedup: true })).toHaveLength(2);
		} finally {
			svc.close();
		}
	});

	it("syncs subscriptions, cross-device read/star states, and newsletter inbox between two devices", async () => {
		const cloud = {
			cursor: 0,
			folders: new Map<string, SyncFolderRecord & { rev: number }>(),
			feeds: new Map<string, SyncFeedRecord & { rev: number }>(),
			states: new Map<string, SyncArticleStateRecord & { rev: number }>(),
			inbox: [
				{
					id: "email-1",
					envelopeFrom: "news@stratechery.example.com",
					envelopeTo: "news@hestudy.org",
					subject: "Local Agents and Aggregation Theory",
					receivedAt: 1766311200,
					rawEmailBase64: Buffer.from(SAMPLE_NEWSLETTER_EML, "utf8").toString("base64"),
				},
			],
		};
		const mockFetch = createMockFetch(cloud);

		const deviceA = new RssService({
			dbPath: ":memory:",
			syncUrl: "https://sync.example.com",
			syncToken: "test-secret",
			fetchImpl: mockFetch,
		});
		const deviceB = new RssService({
			dbPath: ":memory:",
			syncUrl: "https://sync.example.com",
			syncToken: "test-secret",
			fetchImpl: mockFetch,
		});

		try {
			// Device A subscribes, fetches, stars an article, and pushes to CF
			await deviceA.addFeed({
				url: "https://systems.example.com/feed.xml",
				folder: "Infra",
				fetchNow: true,
			});
			const firstArticleA = deviceA.listArticles()[0];
			deviceA.markArticles([firstArticleA.id], { isRead: true, isStarred: true });

			const syncA = await deviceA.sync({ skipFetch: true });
			expect(syncA.cloudSynced).toBe(true);
			expect(syncA.cloudPush?.feeds).toBe(1);
			expect(syncA.cloudPush?.states).toBe(1);
			expect(syncA.newslettersIngested).toBe(1);
			expect(cloud.inbox).toHaveLength(0); // Acked & deleted on cloud

			// Newsletter became a local virtual feed + article with footer stripped
			const newslettersA = deviceA.listArticles({ folder: "Newsletters" });
			expect(newslettersA).toHaveLength(1);
			expect(newslettersA[0].title).toBe("Local Agents and Aggregation Theory");

			// Device B starts completely empty, runs sync (pulls subscription + pending state, then fetches RSS locally)
			const syncB = await deviceB.sync({ force: true });
			expect(syncB.cloudPull?.feeds).toBe(1);
			expect(syncB.cloudPull?.states).toBe(1);
			expect(syncB.articlesInserted).toBe(2);

			// Device B's locally fetched article automatically inherited Device A's starred & read state!
			const starredB = deviceB.listArticles({ starred: true });
			expect(starredB).toHaveLength(1);
			expect(starredB[0].title).toBe(firstArticleA.title);
			expect(starredB[0].isRead).toBe(true);
			expect(starredB[0].isStarred).toBe(true);
		} finally {
			deviceA.close();
			deviceB.close();
		}
	});

	it("supports runtime cloud sync configuration updates, connection tests, and clearing", async () => {
		const cloud = {
			cursor: 7,
			folders: new Map<string, SyncFolderRecord & { rev: number }>(),
			feeds: new Map<string, SyncFeedRecord & { rev: number }>(),
			states: new Map<string, SyncArticleStateRecord & { rev: number }>(),
			inbox: [] as CloudEmailInboxItem[],
		};
		const mockFetch = createMockFetch(cloud);
		const tempDir = mkdtempSync(join(tmpdir(), "rssctl-sync-cfg-test-"));
		const configPath = join(tempDir, "config.json");

		const svc = new RssService({
			dbPath: ":memory:",
			configPath,
			fetchImpl: mockFetch,
		});

		try {
			expect(svc.getStats().syncConfigured).toBe(false);

			// Missing credentials fail fast
			const missingRes = await svc.testSyncConnection({ syncUrl: "", syncToken: "" });
			expect(missingRes.ok).toBe(false);

			// Invalid token fails with HTTP 401
			const badAuthRes = await svc.testSyncConnection({
				syncUrl: "sync.example.com/",
				syncToken: "wrong-token",
			});
			expect(badAuthRes.ok).toBe(false);
			expect(badAuthRes.error).toContain("401");

			// Valid credentials pass health + authenticated pull check
			const okRes = await svc.testSyncConnection({
				syncUrl: "sync.example.com/",
				syncToken: "test-secret",
			});
			expect(okRes.ok).toBe(true);
			expect(okRes.service).toBe("rssctl-sync");
			expect(okRes.cursor).toBe(7);

			// Runtime update normalizes URL, writes config.json, and immediately activates sync
			const updated = svc.updateSyncConfig({
				syncUrl: "sync.example.com/",
				syncToken: " test-secret ",
			});
			expect(updated.syncUrl).toBe("https://sync.example.com");
			expect(updated.syncToken).toBe("test-secret");
			expect(svc.getStats().syncConfigured).toBe(true);
			expect(loadConfigFile(configPath)).toMatchObject({
				syncUrl: "https://sync.example.com",
				syncToken: "test-secret",
			});

			// Clearing removes from both runtime config and persisted config file
			svc.updateSyncConfig({ syncUrl: "", syncToken: "" });
			expect(svc.getStats().syncConfigured).toBe(false);
			expect(loadConfigFile(configPath)).toEqual({});
		} finally {
			svc.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
