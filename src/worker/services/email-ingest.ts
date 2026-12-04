import PostalMime, { type Attachment } from "postal-mime";
import { isSafeHttpUrl } from "./crypto";
import { evaluateFilterRules, incrementRuleMatchCounts, loadActiveFilterRules } from "./filter-rules";
import { createExcerpt, htmlToPlainText, sanitizeHtml } from "./sanitizer";

const INLINE_CID_DATA_URI_MAX_BYTES = 64 * 1024; // 64 KB
const INLINE_CID_R2_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_TO_EXT: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/png": "png",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/avif": "avif",
	"image/svg+xml": "svg",
	"image/bmp": "bmp",
	"image/x-icon": "ico",
	"image/vnd.microsoft.icon": "ico",
};

function uint8ToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

function attachmentContentToBytes(content: Attachment["content"], encoding?: Attachment["encoding"]): Uint8Array | null {
	if (content instanceof Uint8Array) return content;
	if (content instanceof ArrayBuffer) return new Uint8Array(content);
	if (typeof content === "string") {
		if (encoding === "base64") {
			try {
				const bin = atob(content.replace(/\s+/g, ""));
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				return bytes;
			} catch {
				return null;
			}
		}
		return new TextEncoder().encode(content);
	}
	return null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Resolves RFC 2392 inline `cid:` image attachments in newsletter HTML:
 * - Images <= 64 KB are inlined as `data:<mime>;base64,...`.
 * - Larger images (<= 5 MB) are persisted to R2 at `articles/<feedId>/<articleId>/cid/<sha256>.<ext>`
 *   and rewritten to `/api/cid-image?key=...` (which `GET /api/articles/:id` signs on read).
 */
export async function resolveInlineCidImages(
	bucket: R2Bucket | undefined,
	rawHtml: string,
	attachments: Attachment[] | undefined,
	meta: { feedId: string; articleId: string },
): Promise<string> {
	if (!rawHtml || !attachments || attachments.length === 0 || !/cid:/i.test(rawHtml)) {
		return rawHtml;
	}

	const cidMap = new Map<string, string>();
	for (const att of attachments) {
		if (!att.contentId) continue;
		const mimeType = (att.mimeType || "").split(";")[0].trim().toLowerCase();
		if (!mimeType.startsWith("image/")) continue;

		const normalizedCid = att.contentId.trim().replace(/^<+|>+$/g, "").trim().toLowerCase();
		if (!normalizedCid || cidMap.has(normalizedCid)) continue;

		const bytes = attachmentContentToBytes(att.content, att.encoding);
		if (!bytes || bytes.byteLength === 0 || bytes.byteLength > INLINE_CID_R2_MAX_BYTES) continue;

		if (bytes.byteLength <= INLINE_CID_DATA_URI_MAX_BYTES) {
			cidMap.set(normalizedCid, `data:${mimeType};base64,${uint8ToBase64(bytes)}`);
		} else if (bucket) {
			const hash = await sha256Hex(bytes);
			const ext = MIME_TO_EXT[mimeType] || "bin";
			const r2Key = `articles/${meta.feedId}/${meta.articleId}/cid/${hash}.${ext}`;
			await bucket.put(r2Key, bytes, {
				httpMetadata: { contentType: mimeType },
			});
			cidMap.set(normalizedCid, `/api/cid-image?key=${encodeURIComponent(r2Key)}`);
		}
	}

	if (cidMap.size === 0) return rawHtml;

	return rawHtml.replace(/(src\s*=\s*)(["'])cid:([^"']+)\2/gi, (full, prefix: string, quote: string, rawCid: string) => {
		const trimmed = rawCid.trim().replace(/^<+|>+$/g, "");
		let replacement = cidMap.get(trimmed.toLowerCase());
		if (!replacement) {
			try {
				replacement = cidMap.get(decodeURIComponent(trimmed).toLowerCase());
			} catch {
				// ignore malformed percent encoding
			}
		}
		return replacement ? `${prefix}${quote}${replacement}${quote}` : full;
	});
}

export interface NewsletterIngestResult {
	feedId: string;
	articleId: string;
	title: string;
	sender: string;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function extractNewsletterUrlFromHtml(html: string): string | null {
	// Look for common "View in browser" / "Read online" links in newsletter headers
	const match = html.match(
		/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>(?:[^<]*(?:view\s+(?:this\s+email\s+)?in\s+(?:your\s+)?browser|read\s+online|view\s+online|在浏览器中查看)[^<]*)<\/a>/i,
	);
	return match?.[1] || null;
}

/**
 * Parses an incoming RFC 5322 email (from Cloudflare Email Routing `email()` handler
 * or local simulation API), archives raw `.eml` in R2, auto-creates/matches a virtual
 * `newsletter` feed, stores cleaned HTML in R2, inserts article into D1, and triggers AI Workflow.
 */
export async function ingestNewsletterEmail(
	env: Env,
	rawBuffer: ArrayBuffer,
	envelopeFrom?: string,
	envelopeTo?: string,
): Promise<NewsletterIngestResult> {
	const parsed = await PostalMime.parse(rawBuffer);
	const now = Math.floor(Date.now() / 1000);

	const fromAddress = (parsed.from?.address || envelopeFrom || "unknown@newsletter.local").toLowerCase().trim();
	const fromName = (parsed.from?.name || "").trim();

	// Prefer List-ID header when available so multiple sub-addresses of one publication stay grouped
	const listIdHeader = parsed.headers.find((h) => h.key.toLowerCase() === "list-id")?.value?.trim();
	const normalizedListId = listIdHeader ? listIdHeader.replace(/.*<([^>]+)>.*/, "$1").toLowerCase().trim() : null;
	const feedKey = `mailto:${normalizedListId || fromAddress}`;

	const feedTitle = fromName || normalizedListId || fromAddress.split("@")[0] || fromAddress;
	const domain = fromAddress.includes("@") ? fromAddress.split("@")[1] : null;
	const siteUrl = domain && isSafeHttpUrl(`https://${domain}`) ? `https://${domain}` : null;
	const iconUrl = siteUrl ? `${siteUrl}/favicon.ico` : null;

	// Ensure default Newsletter folder exists if present
	const newsletterFolder = await env.DB.prepare("SELECT id FROM folders WHERE id = 'folder-newsletter' LIMIT 1").first<{
		id: string;
	}>();

	let feed = await env.DB.prepare("SELECT id, folder_id, ai_summary_enabled FROM feeds WHERE feed_url = ?")
		.bind(feedKey)
		.first<{ id: string; folder_id: string | null; ai_summary_enabled: number }>();

	if (!feed) {
		const feedId = crypto.randomUUID();
		await env.DB.prepare(
			`INSERT INTO feeds (
				id, folder_id, type, title, feed_url, site_url, icon_url,
				fulltext_mode, ai_summary_enabled, created_at, updated_at
			) VALUES (?, ?, 'newsletter', ?, ?, ?, ?, 'off', 1, ?, ?)`,
		)
			.bind(feedId, newsletterFolder?.id ?? null, feedTitle, feedKey, siteUrl, iconUrl, now, now)
			.run();
		feed = { id: feedId, folder_id: newsletterFolder?.id ?? null, ai_summary_enabled: 1 };
	} else {
		await env.DB.prepare("UPDATE feeds SET last_fetched_at = ?, updated_at = ? WHERE id = ?")
			.bind(now, now, feed.id)
			.run();
	}

	const articleId = crypto.randomUUID();
	const guid = parsed.messageId || `email-${articleId}`;
	const title = (parsed.subject || "(无主题 Newsletter)").trim();
	const publishedAt = parsed.date ? Math.floor(Date.parse(parsed.date) / 1000) || now : now;

	const rawHtml =
		parsed.html ||
		(parsed.text
			? parsed.text
					.split(/\n{2,}/)
					.map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
					.join("\n")
			: "<p>(空邮件正文)</p>");

	const webUrl = extractNewsletterUrlFromHtml(rawHtml);

	// 1. Archive raw email in R2 for troubleshooting / backup
	const dateObj = new Date(now * 1000);
	const yyyy = String(dateObj.getUTCFullYear());
	const mm = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
	const rawEmailKey = `emails/${yyyy}/${mm}/${articleId}.eml`;
	await env.BUCKET.put(rawEmailKey, rawBuffer, {
		httpMetadata: { contentType: "message/rfc822" },
		customMetadata: {
			from: fromAddress,
			to: envelopeTo || "",
			subject: title.slice(0, 200),
		},
	});

	// 2. Resolve inline MIME `cid:` images, then sanitize newsletter HTML (storing canonical URLs in R2)
	const htmlWithCidResolved = await resolveInlineCidImages(env.BUCKET, rawHtml, parsed.attachments, {
		feedId: feed.id,
		articleId,
	});
	const cleanedHtml = await sanitizeHtml(htmlWithCidResolved, {
		baseUrl: webUrl || siteUrl,
		articleTitle: title,
	});
	const contentKey = `articles/${feed.id}/${articleId}/content.html`;
	await env.BUCKET.put(contentKey, cleanedHtml, {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});

	const activeRules = await loadActiveFilterRules(env);
	const ruleEval =
		activeRules.length > 0
			? evaluateFilterRules(
					activeRules,
					{
						title,
						contentText: htmlToPlainText(rawHtml).slice(0, 2000),
						author: fromName || fromAddress,
						url: webUrl,
					},
					{ feedId: feed.id, folderId: feed.folder_id },
				)
			: { action: null, rule: null };

	if (ruleEval.rule) {
		await incrementRuleMatchCounts(env, new Map([[ruleEval.rule.id, 1]])).catch(() => {});
	}

	const isMuted = ruleEval.action === "mute" ? 1 : 0;
	const isBoosted = ruleEval.action === "boost" ? 1 : 0;

	const excerpt = createExcerpt(cleanedHtml);
	await env.DB.prepare(
		`INSERT OR IGNORE INTO articles (
			id, feed_id, guid, url, title, author, published_at, fetched_at,
			excerpt, content_r2_key, raw_email_r2_key, fulltext_status, ai_status,
			is_read, is_muted, is_boosted, matched_rule_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'email', ?, ?, ?, ?, ?)`,
	)
		.bind(
			articleId,
			feed.id,
			guid,
			webUrl,
			title,
			fromName || fromAddress,
			publishedAt,
			now,
			excerpt,
			contentKey,
			rawEmailKey,
			!isMuted && feed.ai_summary_enabled ? "pending" : "skipped",
			isMuted,
			isMuted,
			isBoosted,
			ruleEval.rule?.id ?? null,
		)
		.run();

	// 3. Trigger the same Cloudflare Workflow for AI summary / scoring / translation
	if (!isMuted && feed.ai_summary_enabled) {
		try {
			await env.ARTICLE_PIPELINE.create({
				id: `art-${articleId}`,
				params: { articleId, feedId: feed.id },
			});
		} catch (wfErr) {
			console.error(
				JSON.stringify({
					message: "failed to enqueue workflow for newsletter email",
					articleId,
					error: wfErr instanceof Error ? wfErr.message : String(wfErr),
				}),
			);
		}
	}

	console.log(
		JSON.stringify({
			message: "newsletter email ingested",
			feedId: feed.id,
			articleId,
			from: fromAddress,
			subject: title,
		}),
	);

	return {
		feedId: feed.id,
		articleId,
		title,
		sender: fromName ? `${fromName} <${fromAddress}>` : fromAddress,
	};
}
