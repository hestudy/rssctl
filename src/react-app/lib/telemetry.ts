import type { TelemetryBatchItem } from "../../shared/types";

export type TelemetrySender = (items: TelemetryBatchItem[], useKeepalive: boolean) => Promise<void>;

async function defaultTelemetrySender(items: TelemetryBatchItem[], useKeepalive: boolean): Promise<void> {
	const res = await fetch("/api/telemetry/batch", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ items }),
		keepalive: useKeepalive,
	});
	if (!res.ok) {
		throw new Error(`telemetry batch failed (${res.status})`);
	}
}

export class TelemetryBuffer {
	private seenSessionIds = new Set<string>();
	private pending = new Map<string, TelemetryBatchItem>();
	private sender: TelemetrySender;
	private listenersStarted = false;
	private flushTimerId: number | null = null;
	private flushing = false;

	constructor(sender: TelemetrySender = defaultTelemetrySender) {
		this.sender = sender;
	}

	private upsert(articleId: string, patch: Partial<TelemetryBatchItem>): void {
		const id = articleId.trim();
		if (!id) return;
		const existing = this.pending.get(id) ?? { articleId: id };

		if (typeof patch.impressedAt === "number" && Number.isFinite(patch.impressedAt) && patch.impressedAt > 0) {
			const ts = Math.floor(patch.impressedAt);
			existing.impressedAt =
				existing.impressedAt !== undefined ? Math.min(existing.impressedAt, ts) : ts;
		}
		if (typeof patch.dwellSec === "number" && Number.isFinite(patch.dwellSec) && patch.dwellSec > 0) {
			const sec = Math.min(3600, Math.max(1, Math.round(patch.dwellSec)));
			existing.dwellSec = Math.max(existing.dwellSec ?? 0, sec);
		}
		if (patch.outboundClicked) {
			existing.outboundClicked = true;
		}

		this.pending.set(id, existing);
	}

	recordImpression(articleId: string, impressedAt?: number): void {
		const id = articleId.trim();
		if (!id || this.seenSessionIds.has(id)) return;
		this.seenSessionIds.add(id);
		this.upsert(id, {
			impressedAt: impressedAt ?? Math.floor(Date.now() / 1000),
		});
		if (this.pending.size >= 25) {
			void this.flush(false);
		}
	}

	recordDwell(articleId: string, dwellSec: number): void {
		if (!Number.isFinite(dwellSec) || dwellSec < 1) return;
		this.upsert(articleId, { dwellSec });
	}

	recordOutboundClick(articleId: string): void {
		this.upsert(articleId, { outboundClicked: true });
	}

	getPendingSize(): number {
		return this.pending.size;
	}

	async flush(useKeepalive = false): Promise<void> {
		if (this.pending.size === 0 || (this.flushing && !useKeepalive)) return;
		const batchItems = Array.from(this.pending.values());
		this.pending.clear();

		this.flushing = true;
		try {
			for (let i = 0; i < batchItems.length; i += 50) {
				const chunk = batchItems.slice(i, i + 50);
				try {
					await this.sender(chunk, useKeepalive);
				} catch {
					// Restore failed chunk and any remaining chunks while preserving newer MAX updates
					for (const item of batchItems.slice(i)) {
						this.upsert(item.articleId, item);
					}
					break;
				}
			}
		} finally {
			this.flushing = false;
		}
	}

	startLifecycleListeners(): () => void {
		if (typeof window === "undefined" || this.listenersStarted) {
			return () => {};
		}
		this.listenersStarted = true;

		this.flushTimerId = window.setInterval(() => {
			if (this.pending.size > 0) {
				void this.flush(false);
			}
		}, 30_000);

		const onVisibilityChange = () => {
			if (document.visibilityState === "hidden" && this.pending.size > 0) {
				void this.flush(true);
			}
		};
		const onPageHide = () => {
			if (this.pending.size > 0) {
				void this.flush(true);
			}
		};

		document.addEventListener("visibilitychange", onVisibilityChange);
		window.addEventListener("pagehide", onPageHide);

		return () => {
			if (this.flushTimerId !== null) {
				window.clearInterval(this.flushTimerId);
				this.flushTimerId = null;
			}
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("pagehide", onPageHide);
			this.listenersStarted = false;
		};
	}
}

export const articleTelemetry = new TelemetryBuffer();
