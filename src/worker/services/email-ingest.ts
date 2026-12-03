import PostalMime from "postal-mime";
import { evaluateFilterRules, incrementRuleMatchCounts, loadActiveFilterRules } from "./filter-rules";
import { createExcerpt, htmlToPlainText, sanitizeHtml } from "./sanitizer";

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
	const siteUrl = domain ? `https://${domain}` : null;
	const iconUrl = domain ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64` : null;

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

	// 2. Sanitize newsletter HTML (strips 1x1 open-tracking pixels, layout tables & unsafe scripts)
	const cleanedHtml = await sanitizeHtml(rawHtml, {
		baseUrl: webUrl || siteUrl,
		imageProxySecret: env.IMAGE_PROXY_SECRET,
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
