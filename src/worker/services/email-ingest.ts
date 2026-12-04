import PostalMime, { type Attachment } from "postal-mime";
import type { DedupMode, FeedTier, SourceRole } from "../../shared/types";
import { isSafeHttpUrl } from "./crypto";
import {
	type DedupFeedMeta,
	type DedupIncomingItem,
	matchAndClusterBatch,
	promoteClusterCanonical,
} from "./dedup";
import { evaluateFilterRules, incrementRuleMatchCounts, loadActiveFilterRules } from "./filter-rules";
import { sniffImageMimeType } from "./image-proxy";
import { createExcerpt, htmlToPlainText, sanitizeHtml } from "./sanitizer";
import { getAppSettings } from "./settings";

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

const EXT_TO_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	avif: "image/avif",
	bmp: "image/bmp",
	ico: "image/x-icon",
};

function resolveInlineImageMimeType(att: Attachment, bytes: Uint8Array): string | null {
	const declared = (att.mimeType || "").split(";")[0].trim().toLowerCase();
	if (declared.startsWith("image/")) {
		return declared;
	}
	if (!declared || declared === "application/octet-stream" || declared === "binary/octet-stream") {
		const sniffed = sniffImageMimeType(bytes, declared);
		if (sniffed) return sniffed;
		const extMatch = /\.([a-z0-9]+)$/i.exec((att.filename || "").trim());
		if (extMatch) {
			return EXT_TO_MIME[extMatch[1].toLowerCase()] ?? null;
		}
	}
	return null;
}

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

		const normalizedCid = att.contentId.trim().replace(/^<+|>+$/g, "").trim().toLowerCase();
		if (!normalizedCid || cidMap.has(normalizedCid)) continue;

		const bytes = attachmentContentToBytes(att.content, att.encoding);
		if (!bytes || bytes.byteLength === 0 || bytes.byteLength > INLINE_CID_R2_MAX_BYTES) continue;

		const mimeType = resolveInlineImageMimeType(att, bytes);
		if (!mimeType) continue;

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

	return rawHtml.replace(
		/(src\s*=\s*)(?:(["'])cid:([^"']+)\2|cid:([^\s"'<>]+?)(?=\s|\/?>|$))/gi,
		(full, prefix: string, quote: string | undefined, quotedCid: string | undefined, unquotedCid: string | undefined) => {
			const rawCid = quotedCid ?? unquotedCid ?? "";
			const trimmed = rawCid.trim().replace(/^<+|>+$/g, "");
			let replacement = cidMap.get(trimmed.toLowerCase());
			if (!replacement) {
				try {
					replacement = cidMap.get(decodeURIComponent(trimmed).toLowerCase());
				} catch {
					// ignore malformed percent encoding
				}
			}
			if (!replacement) return full;
			const outQuote = quote || '"';
			return `${prefix}${outQuote}${replacement}${outQuote}`;
		},
	);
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

	let feed = await env.DB.prepare(
		"SELECT id, folder_id, tier, feed_url, site_url, ai_summary_enabled, dedup_mode, source_role FROM feeds WHERE feed_url = ?",
	)
		.bind(feedKey)
		.first<{
			id: string;
			folder_id: string | null;
			tier: FeedTier;
			feed_url: string;
			site_url: string | null;
			ai_summary_enabled: number;
			dedup_mode: DedupMode;
			source_role: SourceRole;
		}>();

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
		feed = {
			id: feedId,
			folder_id: newsletterFolder?.id ?? null,
			tier: "normal",
			feed_url: feedKey,
			site_url: siteUrl,
			ai_summary_enabled: 1,
			dedup_mode: "inherit",
			source_role: "auto",
		};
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

	const [settings, activeRules] = await Promise.all([getAppSettings(env), loadActiveFilterRules(env)]);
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

	// 2. Run Layer 1/2 dedup (`feedType: 'newsletter'` enables roundup protection so multi-story digests
	//    only match deterministically on exact canonical URL or content hash)
	const feedsById = new Map<string, DedupFeedMeta>([
		[
			feed.id,
			{
				id: feed.id,
				type: "newsletter",
				tier: feed.tier || "normal",
				feed_url: feed.feed_url,
				site_url: feed.site_url,
				dedup_mode: feed.dedup_mode ?? "inherit",
				source_role: feed.source_role ?? "auto",
				title: feedTitle,
			},
		],
	]);
	const incomingItem: DedupIncomingItem = {
		id: articleId,
		feedId: feed.id,
		guid,
		url: webUrl,
		title,
		author: fromName || fromAddress,
		publishedAt,
		fetchedAt: now,
		contentHtml: rawHtml,
		fulltextStatus: "email",
		isBoosted,
	};

	const batchDedup = !isMuted
		? await matchAndClusterBatch(env, [incomingItem], feedsById, settings)
		: null;
	const fp = batchDedup?.fingerprints.get(articleId) ?? null;
	const decision = batchDedup?.decisions.get(articleId) ?? null;
	const isPromotingNewcomer = Boolean(decision && decision.promoteNewcomer);
	const isFoldedDuplicate = Boolean(decision && !isPromotingNewcomer);

	// 3. Resolve inline MIME `cid:` images & sanitize HTML (skip R2 body put when exact duplicate doesn't enrich)
	let contentKey: string | null = null;
	let excerpt: string;
	if (isFoldedDuplicate && decision?.skipR2Put) {
		excerpt = createExcerpt(rawHtml);
	} else {
		const htmlWithCidResolved = await resolveInlineCidImages(env.BUCKET, rawHtml, parsed.attachments, {
			feedId: feed.id,
			articleId,
		});
		const cleanedHtml = await sanitizeHtml(htmlWithCidResolved, {
			baseUrl: webUrl || siteUrl,
			articleTitle: title,
		});
		contentKey = `articles/${feed.id}/${articleId}/content.html`;
		await env.BUCKET.put(contentKey, cleanedHtml, {
			httpMetadata: { contentType: "text/html; charset=utf-8" },
		});
		excerpt = createExcerpt(cleanedHtml);
	}

	const willAutoAi = Boolean(!isMuted && !isFoldedDuplicate && feed.ai_summary_enabled);
	let copiedAiSummary = false;

	if (isFoldedDuplicate && decision) {
		await env.DB.batch([
			env.DB.prepare(
				`INSERT OR IGNORE INTO articles (
					id, feed_id, guid, url, title, author, published_at, fetched_at,
					excerpt, content_r2_key, raw_email_r2_key, fulltext_status, ai_status,
					is_read, read_at, is_muted, is_boosted, matched_rule_id,
					canonical_url, canonical_url_hash, norm_title_hash, content_hash,
					simhash_hi, simhash_lo, comments_url,
					dedup_cluster_id, canonical_article_id, dedup_state,
					dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state
				) VALUES (
					?, ?, ?, ?, ?, ?, ?, ?,
					?, ?, ?, 'email', 'skipped',
					COALESCE((SELECT is_read FROM articles WHERE id = ?), 0),
					(SELECT read_at FROM articles WHERE id = ?),
					0, ?, ?,
					?, ?, ?, ?,
					?, ?, ?,
					?, ?, 'duplicate',
					0, ?, ?, 2
				)`,
			).bind(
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
				decision.matchedArticleId,
				decision.matchedArticleId,
				isBoosted,
				ruleEval.rule?.id ?? null,
				fp?.canonicalUrl ?? null,
				fp?.canonicalUrlHash ?? null,
				fp?.normTitleHash ?? null,
				fp?.contentHash ?? null,
				fp?.simhashHi ?? null,
				fp?.simhashLo ?? null,
				fp?.commentsUrl ?? null,
				decision.clusterId,
				decision.matchedArticleId,
				decision.reason,
				decision.score,
			),
			env.DB.prepare(
				`UPDATE articles
				 SET dedup_cluster_id = COALESCE(dedup_cluster_id, ?),
				     dedup_state = CASE WHEN (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?) > 0 THEN 'canonical' ELSE dedup_state END,
				     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
				     is_boosted = MAX(is_boosted, ?)
				 WHERE id = ? AND canonical_article_id IS NULL`,
			).bind(decision.clusterId, decision.matchedArticleId, decision.matchedArticleId, isBoosted, decision.matchedArticleId),
		]);
	} else if (isPromotingNewcomer && decision) {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO articles (
				id, feed_id, guid, url, title, author, published_at, fetched_at,
				excerpt, content_r2_key, raw_email_r2_key, fulltext_status, ai_status,
				is_read, is_muted, is_boosted, matched_rule_id,
				canonical_url, canonical_url_hash, norm_title_hash, content_hash,
				simhash_hi, simhash_lo, comments_url,
				dedup_cluster_id, canonical_article_id, dedup_state,
				dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state
			) VALUES (
				?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, 'email', ?,
				0, 0, ?, ?,
				?, ?, ?, ?,
				?, ?, ?,
				?, ?, 'duplicate',
				0, ?, ?, 2
			)`,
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
				willAutoAi ? "pending" : "skipped",
				isBoosted,
				ruleEval.rule?.id ?? null,
				fp?.canonicalUrl ?? null,
				fp?.canonicalUrlHash ?? null,
				fp?.normTitleHash ?? null,
				fp?.contentHash ?? null,
				fp?.simhashHi ?? null,
				fp?.simhashLo ?? null,
				fp?.commentsUrl ?? null,
				decision.clusterId,
				decision.matchedArticleId,
				decision.reason,
				decision.score,
			)
			.run();

		const promoRes = await promoteClusterCanonical(env, articleId, {
			force: true,
			reason: decision.reason,
			score: decision.score,
		});
		copiedAiSummary = promoRes.promoted && promoRes.copiedAiSummary;
	} else {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO articles (
				id, feed_id, guid, url, title, author, published_at, fetched_at,
				excerpt, content_r2_key, raw_email_r2_key, fulltext_status, ai_status,
				is_read, is_muted, is_boosted, matched_rule_id,
				canonical_url, canonical_url_hash, norm_title_hash, content_hash,
				simhash_hi, simhash_lo, comments_url,
				dedup_state, dedup_sibling_count, semantic_state
			) VALUES (
				?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, 'email', ?,
				?, ?, ?, ?,
				?, ?, ?, ?,
				?, ?, ?,
				'none', 0, 2
			)`,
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
				willAutoAi ? "pending" : "skipped",
				isMuted,
				isMuted,
				isBoosted,
				ruleEval.rule?.id ?? null,
				fp?.canonicalUrl ?? null,
				fp?.canonicalUrlHash ?? null,
				fp?.normTitleHash ?? null,
				fp?.contentHash ?? null,
				fp?.simhashHi ?? null,
				fp?.simhashLo ?? null,
				fp?.commentsUrl ?? null,
			)
			.run();
	}

	// 4. Trigger Cloudflare Workflow for AI summary / scoring / translation (skipped for muted or folded duplicates)
	if (willAutoAi && !copiedAiSummary) {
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
