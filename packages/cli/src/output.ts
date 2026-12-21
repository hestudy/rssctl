import type { Article, ArticleCompact, Digest, FeedWithStats } from "@rssctl/shared";

export function formatTimestamp(unixSec: number | null | undefined): string {
	if (!unixSec) return "-";
	return new Date(unixSec * 1000).toISOString().replace("T", " ").slice(0, 16);
}

export function shortId(id: string): string {
	return id.slice(0, 8);
}

export function parseDurationOrDateToUnix(raw: string): number {
	const trimmed = raw.trim();
	const rel = /^(\d+)\s*(m|min|h|hr|d|w)$/i.exec(trimmed);
	if (rel) {
		const amount = Number.parseInt(rel[1], 10);
		const unit = rel[2].toLowerCase();
		const mult =
			unit === "m" || unit === "min"
				? 60
				: unit === "h" || unit === "hr"
					? 3600
					: unit === "d"
						? 86400
						: 7 * 86400;
		return Math.floor(Date.now() / 1000) - amount * mult;
	}
	if (/^\d{10}$/.test(trimmed)) return Number.parseInt(trimmed, 10);
	const ms = Date.parse(trimmed);
	if (Number.isNaN(ms)) {
		throw new Error(`Invalid time expression "${raw}". Use e.g. 24h, 7d, 30m, or ISO date YYYY-MM-DD.`);
	}
	return Math.floor(ms / 1000);
}

export function formatArticlesMarkdown(articles: ArticleCompact[], compact = false): string {
	if (articles.length === 0) return "_No articles found._";
	return articles
		.map((a) => {
			const flags = [
				a.isRead ? "read" : "unread",
				a.isStarred ? "★" : null,
				a.score != null ? `score:${a.score}/5` : null,
				a.tags.length > 0 ? `tags:${a.tags.join(",")}` : null,
			]
				.filter(Boolean)
				.join(" · ");
			const displayTitle = a.titleZh ? `${a.titleZh} (${a.title})` : a.title;
			if (compact) {
				return `- \`${shortId(a.id)}\` **${displayTitle}** — *${a.feedTitle}* (${formatTimestamp(a.publishedAt)}) [${flags}]`;
			}
			const lines = [
				`### ${displayTitle}`,
				`- **ID**: \`${a.id}\` | **Feed**: ${a.feedTitle}${a.folderName ? ` (${a.folderName})` : ""} | **Date**: ${formatTimestamp(a.publishedAt)} | ${flags}`,
			];
			if (a.url) lines.push(`- **URL**: ${a.url}`);
			if (a.tldr) lines.push(`- **TL;DR**: ${a.tldr}`);
			else if (a.excerpt) lines.push(`- **Excerpt**: ${a.excerpt}`);
			return lines.join("\n");
		})
		.join(compact ? "\n" : "\n\n");
}

export function formatArticleMarkdown(article: Article): string {
	const lines: string[] = [
		`# ${article.annotation.titleZh ? `${article.annotation.titleZh} — ${article.title}` : article.title}`,
		"",
		`- **ID**: \`${article.id}\``,
		`- **Feed**: ${article.feedTitle}${article.folderName ? ` (${article.folderName})` : ""}`,
		`- **Published**: ${formatTimestamp(article.publishedAt)}`,
		`- **Status**: ${article.isRead ? "read" : "unread"}${article.isStarred ? ", starred" : ""}${article.isArchived ? ", archived" : ""} | fulltext: ${article.fulltextStatus} | words: ${article.wordCount}`,
	];
	if (article.author) lines.push(`- **Author**: ${article.author}`);
	if (article.url) lines.push(`- **URL**: ${article.url}`);
	if (article.annotation.score != null || article.annotation.tags.length > 0) {
		lines.push(
			`- **Annotation**: score=${article.annotation.score ?? "-"}/5 | tags=${article.annotation.tags.join(", ") || "-"}`,
		);
	}
	if (article.annotation.tldr) {
		lines.push("", `> **TL;DR**: ${article.annotation.tldr}`);
	}
	if (article.annotation.summary) {
		lines.push("", "## Summary", "", article.annotation.summary);
	}
	if (article.annotation.notes) {
		lines.push("", "## Notes", "", article.annotation.notes);
	}
	lines.push("", "## Content", "", article.contentMd || "_Empty content_");
	return lines.join("\n");
}

export function formatFeedsText(feeds: FeedWithStats[]): string {
	if (feeds.length === 0) return "No feeds subscribed yet.";
	return feeds
		.map((f) => {
			const folder = f.folderName ? `[${f.folderName}] ` : "";
			const err = f.errorCount > 0 ? ` (err:${f.errorCount})` : "";
			return `${shortId(f.id)}  ${folder}${f.title}  unread:${f.unreadCount}/${f.totalCount}${err}\n          ${f.feedUrl}`;
		})
		.join("\n");
}

export function formatDigestsMarkdown(digests: Digest[]): string {
	if (digests.length === 0) return "_No digests saved yet._";
	return digests
		.map(
			(d) =>
				`- \`${shortId(d.id)}\` **${d.title}** (${d.editionDate} · ${d.kind} · ${d.articleIds.length} articles · by ${d.createdBy || "agent"})`,
		)
		.join("\n");
}

export function formatDigestMarkdown(digest: Digest): string {
	return [
		`# ${digest.title}`,
		"",
		`- **ID**: \`${digest.id}\` | **Date**: ${digest.editionDate} | **Kind**: ${digest.kind} | **By**: ${digest.createdBy || "agent"}`,
		"",
		digest.contentMd,
	].join("\n");
}
