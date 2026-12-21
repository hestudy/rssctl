import type { FeedType, FulltextMode } from "./types.js";

export interface SyncFolderRecord {
	id: string;
	name: string;
	sortOrder: number;
	updatedAt: number;
	deletedAt: number | null;
}

export interface SyncFeedRecord {
	id: string;
	folderId: string | null;
	type: FeedType;
	title: string;
	feedUrl: string;
	siteUrl: string | null;
	description: string | null;
	iconUrl: string | null;
	fulltextMode: FulltextMode;
	fetchIntervalMin: number;
	updatedAt: number;
	deletedAt: number | null;
}

export interface SyncArticleStateRecord {
	articleKey: string;
	feedUrl: string | null;
	articleUrl: string | null;
	title: string | null;
	isRead: boolean;
	isStarred: boolean;
	isArchived: boolean;
	updatedAt: number;
}

export interface SyncPullResponse {
	cursor: number;
	folders: SyncFolderRecord[];
	feeds: SyncFeedRecord[];
	states: SyncArticleStateRecord[];
}

export interface SyncPushRequest {
	folders?: SyncFolderRecord[];
	feeds?: SyncFeedRecord[];
	states?: SyncArticleStateRecord[];
}

export interface SyncPushResponse {
	cursor: number;
	applied: {
		folders: number;
		feeds: number;
		states: number;
	};
}

export interface CloudEmailInboxItem {
	id: string;
	envelopeFrom: string;
	envelopeTo: string;
	subject: string | null;
	receivedAt: number;
	rawEmailBase64: string;
}

export interface CloudEmailInboxListResponse {
	items: CloudEmailInboxItem[];
}

export interface CloudEmailInboxAckRequest {
	ids: string[];
}

export interface CloudEmailInboxAckResponse {
	acked: number;
}

/**
 * Normalizes a URL for cross-device deterministic article keys
 * (drops hash fragments and common tracking query params like utm_*).
 */
export function normalizeTrackingUrl(rawUrl: string | null | undefined): string {
	if (!rawUrl) return "";
	try {
		const u = new URL(rawUrl.trim());
		u.hash = "";
		for (const key of Array.from(u.searchParams.keys())) {
			const lower = key.toLowerCase();
			if (
				lower.startsWith("utm_") ||
				lower === "fbclid" ||
				lower === "gclid" ||
				lower === "mc_cid" ||
				lower === "mc_eid" ||
				lower === "ref" ||
				lower === "spm"
			) {
				u.searchParams.delete(key);
			}
		}
		u.searchParams.sort();
		let normalized = u.toString();
		if (normalized.endsWith("/") && u.pathname !== "/") {
			normalized = normalized.slice(0, -1);
		}
		return normalized;
	} catch {
		return rawUrl.trim();
	}
}

/**
 * Computes a deterministic cross-device article key using Web Crypto SHA-256.
 * Two machines fetching the same RSS feed produce the same key.
 */
export async function computeArticleKey(feedUrl: string, guid: string, articleUrl?: string | null): Promise<string> {
	const normFeed = normalizeTrackingUrl(feedUrl) || feedUrl.trim().toLowerCase();
	const normUrl = normalizeTrackingUrl(articleUrl);
	const identity = normUrl || guid.trim();
	const payload = new TextEncoder().encode(`${normFeed}\0${identity}`);
	const digest = await crypto.subtle.digest("SHA-256", payload);
	return Array.from(new Uint8Array(digest))
		.slice(0, 16)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
