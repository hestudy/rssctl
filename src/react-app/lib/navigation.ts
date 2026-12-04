export type SmartView = "unread" | "all" | "high-score" | "starred" | "newsletters" | "digest" | "health";

export type NavSelection =
	| { kind: "view"; view: SmartView; digestDate?: string }
	| { kind: "folder"; folderId: string; name: string }
	| { kind: "feed"; feedId: string; name: string };

export interface ParsedRoute {
	selection: NavSelection;
	articleId: string | null;
	digestDate?: string;
}

export type OverlayKind =
	| "drawer"
	| "add-feed"
	| "edit-feed"
	| "edit-folder"
	| "create-folder"
	| "opml"
	| "settings"
	| "shortcuts";

export interface AppHistoryState {
	__cfRss: true;
	layer: "list" | "article" | "overlay";
	overlay?: OverlayKind;
	/** Optional entity ID for overlays like edit-feed / edit-folder so browser forward can recover or gracefully fall back */
	targetId?: string;
	/** Marks entries pushed within the current app session so UI Back can safely call history.back() */
	inApp?: true;
}

const DEFAULT_SMART_VIEW: SmartView = "high-score";
const VALID_SMART_VIEWS = new Set<string>(["unread", "all", "high-score", "starred", "newsletters", "digest", "health"]);
const ARTICLE_SUPPORTED_VIEWS = new Set<string>(["unread", "all", "high-score", "starred", "newsletters"]);

function safeDecodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/**
 * Parses path-based routes into list selection + optional articleId (and digestDate for /digest/:date):
 * - `/` or `/high-score` -> AI 精选 (default view)
 * - `/unread`, `/all`, `/starred`, `/newsletters`, `/digest`, `/health` -> smart views
 * - `/digest/:date` or `/digest/:date/articles/:id` -> digest edition + optional article
 * - `/articles/:id` or `/:view/articles/:id` -> view + article
 * - `/folders/:folderId` or `/folders/:folderId/articles/:id` -> folder + optional article
 * - `/feeds/:feedId` or `/feeds/:feedId/articles/:id` -> feed + optional article
 */
export function parseRoutePath(pathname: string): ParsedRoute {
	const cleaned = pathname.split(/[?#]/, 1)[0] || "/";
	const segments = cleaned
		.split("/")
		.filter(Boolean)
		.map(safeDecodeSegment);

	if (segments.length === 0) {
		return { selection: { kind: "view", view: DEFAULT_SMART_VIEW }, articleId: null };
	}

	// /articles/:articleId (canonical short URL for default high-score view or direct link)
	if (segments.length === 2 && segments[0] === "articles" && segments[1]) {
		return { selection: { kind: "view", view: DEFAULT_SMART_VIEW }, articleId: segments[1] };
	}

	// /:view
	if (segments.length === 1 && VALID_SMART_VIEWS.has(segments[0])) {
		return { selection: { kind: "view", view: segments[0] as SmartView }, articleId: null };
	}

	// /digest/:date[/articles/:articleId]
	if (segments[0] === "digest" && segments[1] && segments[1] !== "articles") {
		if (segments.length === 2) {
			return {
				selection: { kind: "view", view: "digest", digestDate: segments[1] },
				articleId: null,
				digestDate: segments[1],
			};
		}
		if (segments.length === 4 && segments[2] === "articles" && segments[3]) {
			return {
				selection: { kind: "view", view: "digest", digestDate: segments[1] },
				articleId: segments[3],
				digestDate: segments[1],
			};
		}
	}

	// /:view/articles/:articleId
	if (segments.length === 3 && ARTICLE_SUPPORTED_VIEWS.has(segments[0]) && segments[1] === "articles" && segments[2]) {
		return { selection: { kind: "view", view: segments[0] as SmartView }, articleId: segments[2] };
	}

	// /folders/:folderId[/articles/:articleId]
	if (segments[0] === "folders" && segments[1]) {
		if (segments.length === 2) {
			return { selection: { kind: "folder", folderId: segments[1], name: "" }, articleId: null };
		}
		if (segments.length === 4 && segments[2] === "articles" && segments[3]) {
			return { selection: { kind: "folder", folderId: segments[1], name: "" }, articleId: segments[3] };
		}
	}

	// /feeds/:feedId[/articles/:articleId]
	if (segments[0] === "feeds" && segments[1]) {
		if (segments.length === 2) {
			return { selection: { kind: "feed", feedId: segments[1], name: "" }, articleId: null };
		}
		if (segments.length === 4 && segments[2] === "articles" && segments[3]) {
			return { selection: { kind: "feed", feedId: segments[1], name: "" }, articleId: segments[3] };
		}
	}

	return { selection: { kind: "view", view: DEFAULT_SMART_VIEW }, articleId: null };
}

/**
 * Builds canonical path-based URL for the given list selection and optional articleId / digestDate.
 */
export function buildRoutePath(
	selection: NavSelection,
	articleId: string | null = null,
	digestDate?: string | null,
): string {
	const encodedArticle = articleId ? encodeURIComponent(articleId) : null;

	if (selection.kind === "view") {
		if (selection.view === "digest") {
			const resolvedDate = (digestDate ?? selection.digestDate)?.trim() || null;
			if (!resolvedDate) {
				return "/digest";
			}
			const base = `/digest/${encodeURIComponent(resolvedDate)}`;
			return encodedArticle ? `${base}/articles/${encodedArticle}` : base;
		}
		if (selection.view === "health") {
			return "/health";
		}
		if (selection.view === DEFAULT_SMART_VIEW) {
			return encodedArticle ? `/articles/${encodedArticle}` : "/";
		}
		return encodedArticle ? `/${selection.view}/articles/${encodedArticle}` : `/${selection.view}`;
	}

	if (selection.kind === "folder") {
		const base = `/folders/${encodeURIComponent(selection.folderId)}`;
		return encodedArticle ? `${base}/articles/${encodedArticle}` : base;
	}

	const base = `/feeds/${encodeURIComponent(selection.feedId)}`;
	return encodedArticle ? `${base}/articles/${encodedArticle}` : base;
}

export function isSameSelection(a: NavSelection, b: NavSelection): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "view" && b.kind === "view") {
		if (a.view !== b.view) return false;
		if (a.view === "digest") return (a.digestDate ?? null) === (b.digestDate ?? null);
		return true;
	}
	if (a.kind === "folder" && b.kind === "folder") return a.folderId === b.folderId;
	if (a.kind === "feed" && b.kind === "feed") return a.feedId === b.feedId;
	return false;
}

export function isAppHistoryState(state: unknown): state is AppHistoryState {
	if (!state || typeof state !== "object") return false;
	return (state as Partial<AppHistoryState>).__cfRss === true;
}

export function getCurrentHistoryState(): AppHistoryState | null {
	if (typeof window === "undefined") return null;
	return isAppHistoryState(window.history.state) ? window.history.state : null;
}

export function readCurrentRoute(): ParsedRoute {
	if (typeof window === "undefined") {
		return { selection: { kind: "view", view: DEFAULT_SMART_VIEW }, articleId: null };
	}
	return parseRoutePath(window.location.pathname);
}

export function ensureInitialHistoryState(route: ParsedRoute): void {
	if (typeof window === "undefined") return;
	if (getCurrentHistoryState()) return;

	const canonicalPath = buildRoutePath(route.selection, route.articleId, route.digestDate);
	const initialState: AppHistoryState = {
		__cfRss: true,
		layer: route.articleId ? "article" : "list",
	};
	window.history.replaceState(initialState, "", canonicalPath);
}

export function pushHistoryEntry(state: AppHistoryState, path: string): void {
	if (typeof window === "undefined") return;
	window.history.pushState(state, "", path);
}

export function replaceHistoryEntry(state: AppHistoryState, path: string): void {
	if (typeof window === "undefined") return;
	window.history.replaceState(state, "", path);
}
