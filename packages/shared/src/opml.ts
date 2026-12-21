import { XMLParser } from "fast-xml-parser";

export interface OpmlOutlineItem {
	title: string;
	feedUrl: string;
	siteUrl: string | null;
	folderName: string | null;
}

const opmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	trimValues: true,
	parseTagValue: false,
	parseAttributeValue: false,
});

function toArray<T>(value: T | T[] | undefined | null): T[] {
	if (value == null) return [];
	return Array.isArray(value) ? value : [value];
}

export function parseOpml(opmlXml: string): OpmlOutlineItem[] {
	const doc = opmlParser.parse(opmlXml) as {
		opml?: { body?: { outline?: unknown } };
	};
	const rootOutlines = toArray(doc.opml?.body?.outline);
	const items: OpmlOutlineItem[] = [];

	function walk(node: unknown, currentFolder: string | null): void {
		if (!node || typeof node !== "object") return;
		const obj = node as Record<string, unknown>;
		const xmlUrl = typeof obj["@_xmlUrl"] === "string" ? obj["@_xmlUrl"].trim() : "";
		const title = String(obj["@_title"] || obj["@_text"] || "").trim();
		const htmlUrl = typeof obj["@_htmlUrl"] === "string" ? obj["@_htmlUrl"].trim() : null;

		if (xmlUrl) {
			items.push({
				title: title || xmlUrl,
				feedUrl: xmlUrl,
				siteUrl: htmlUrl || null,
				folderName: currentFolder,
			});
			return;
		}

		const children = toArray(obj.outline);
		const folder = title || currentFolder;
		for (const child of children) {
			walk(child, folder);
		}
	}

	for (const node of rootOutlines) {
		walk(node, null);
	}

	return items;
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export function generateOpml(
	folders: Array<{ id: string; name: string }>,
	feeds: Array<{
		folderId: string | null;
		type: string;
		title: string;
		feedUrl: string;
		siteUrl: string | null;
	}>,
): string {
	const rssFeeds = feeds.filter((f) => f.type === "rss");
	const folderMap = new Map(folders.map((f) => [f.id, f.name]));
	const grouped = new Map<string, typeof rssFeeds>();

	for (const feed of rssFeeds) {
		const group = (feed.folderId && folderMap.get(feed.folderId)) || "";
		const list = grouped.get(group) || [];
		list.push(feed);
		grouped.set(group, list);
	}

	const lines: string[] = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<opml version="2.0">',
		"  <head>",
		"    <title>rssctl Subscriptions</title>",
		`    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
		"  </head>",
		"  <body>",
	];

	for (const [folderName, list] of grouped.entries()) {
		if (folderName) {
			lines.push(`    <outline text="${escapeXml(folderName)}" title="${escapeXml(folderName)}">`);
			for (const f of list) {
				lines.push(
					`      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.feedUrl)}"${f.siteUrl ? ` htmlUrl="${escapeXml(f.siteUrl)}"` : ""} />`,
				);
			}
			lines.push("    </outline>");
		} else {
			for (const f of list) {
				lines.push(
					`    <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.feedUrl)}"${f.siteUrl ? ` htmlUrl="${escapeXml(f.siteUrl)}"` : ""} />`,
				);
			}
		}
	}

	lines.push("  </body>", "</opml>");
	return lines.join("\n");
}
