import type {
	CloudEmailInboxAckResponse,
	CloudEmailInboxListResponse,
	SyncPullResponse,
	SyncPushRequest,
	SyncPushResponse,
} from "@rssctl/shared";

export interface SyncClientOptions {
	baseUrl: string;
	token: string;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

export class CloudSyncClient {
	private readonly baseUrl: string;
	private readonly token: string;
	private readonly timeoutMs: number;
	private readonly fetchFn: typeof fetch;

	constructor(options: SyncClientOptions) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.token = options.token;
		this.timeoutMs = options.timeoutMs ?? 20_000;
		this.fetchFn = options.fetchImpl ?? fetch;
	}

	private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const res = await this.fetchFn(`${this.baseUrl}${path}`, {
				...init,
				signal: controller.signal,
				headers: {
					Authorization: `Bearer ${this.token}`,
					"Content-Type": "application/json",
					...(init.headers || {}),
				},
			});
			if (!res.ok) {
				const body = await res.text().catch(() => "");
				throw new Error(`Sync worker HTTP ${res.status}: ${body || res.statusText}`);
			}
			return (await res.json()) as T;
		} finally {
			clearTimeout(timer);
		}
	}

	async health(): Promise<{ ok: boolean; service?: string }> {
		return this.request("/health", { method: "GET" });
	}

	async pull(sinceCursor: number): Promise<SyncPullResponse> {
		const q = new URLSearchParams({ since: String(Math.max(0, Math.floor(sinceCursor))) });
		return this.request<SyncPullResponse>(`/api/sync/pull?${q.toString()}`, { method: "GET" });
	}

	async push(payload: SyncPushRequest): Promise<SyncPushResponse> {
		return this.request<SyncPushResponse>("/api/sync/push", {
			method: "POST",
			body: JSON.stringify(payload),
		});
	}

	async listEmailInbox(limit = 50): Promise<CloudEmailInboxListResponse> {
		return this.request<CloudEmailInboxListResponse>(`/api/inbox?limit=${limit}`, { method: "GET" });
	}

	async ackEmailInbox(ids: string[]): Promise<CloudEmailInboxAckResponse> {
		return this.request<CloudEmailInboxAckResponse>("/api/inbox/ack", {
			method: "POST",
			body: JSON.stringify({ ids }),
		});
	}
}
