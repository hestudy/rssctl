export type FeedType = "rss" | "newsletter";
export type FulltextMode = "auto" | "always" | "off";
export type FulltextStatus = "rss" | "fetched" | "failed" | "email";

export interface Folder {
	id: string;
	name: string;
	sortOrder: number;
	createdAt: number;
	updatedAt: number;
	deletedAt: number | null;
}

export interface Feed {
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
	etag: string | null;
	lastModified: string | null;
	lastFetchedAt: number | null;
	nextFetchAt: number | null;
	errorCount: number;
	lastError: string | null;
	createdAt: number;
	updatedAt: number;
	deletedAt: number | null;
}

export interface FeedWithStats extends Feed {
	folderName: string | null;
	unreadCount: number;
	totalCount: number;
}

export interface ArticleAnnotation {
	tldr: string | null;
	summary: string | null;
	score: number | null;
	tags: string[];
	titleZh: string | null;
	notes: string | null;
	annotatedBy: string | null;
	annotatedAt: number | null;
}

export interface Article {
	id: string;
	articleKey: string;
	feedId: string;
	feedTitle: string;
	folderName: string | null;
	guid: string;
	title: string;
	url: string | null;
	author: string | null;
	publishedAt: number;
	fetchedAt: number;
	excerpt: string;
	contentHtml: string;
	contentMd: string;
	fulltextStatus: FulltextStatus;
	wordCount: number;
	isRead: boolean;
	isStarred: boolean;
	isArchived: boolean;
	stateUpdatedAt: number;
	annotation: ArticleAnnotation;
}

export interface ArticleCompact {
	id: string;
	articleKey: string;
	feedId: string;
	feedTitle: string;
	folderName: string | null;
	title: string;
	titleZh: string | null;
	url: string | null;
	author: string | null;
	publishedAt: number;
	excerpt: string;
	fulltextStatus: FulltextStatus;
	wordCount: number;
	isRead: boolean;
	isStarred: boolean;
	isArchived: boolean;
	score: number | null;
	tags: string[];
	tldr: string | null;
	annotatedAt: number | null;
}

export interface Digest {
	id: string;
	title: string;
	editionDate: string;
	kind: string;
	contentMd: string;
	articleIds: string[];
	createdBy: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface LocalConfig {
	dbPath?: string;
	syncUrl?: string;
	syncToken?: string;
	concurrency?: number;
	fetchTimeoutMs?: number;
	defaultFulltextMode?: FulltextMode;
}

export interface FetchFeedSummary {
	feedId: string;
	title: string;
	status: "ok" | "not_modified" | "error" | "skipped";
	inserted: number;
	updated: number;
	error?: string;
}

export interface SyncRunSummary {
	cloudSynced: boolean;
	cloudPull?: {
		folders: number;
		feeds: number;
		states: number;
		cursor: number;
	};
	cloudPush?: {
		folders: number;
		feeds: number;
		states: number;
		cursor: number;
	};
	newslettersIngested: number;
	feedsFetched: number;
	articlesInserted: number;
	feedErrors: Array<{ feedId: string; title: string; error: string }>;
}
