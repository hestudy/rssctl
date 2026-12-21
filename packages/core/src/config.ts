import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LocalConfig } from "@rssctl/shared";

export interface ResolvedConfig {
	configPath: string;
	dbPath: string;
	syncUrl: string | null;
	syncToken: string | null;
	concurrency: number;
	fetchTimeoutMs: number;
	defaultFulltextMode: "auto" | "always" | "off";
}

export function getDefaultConfigDir(): string {
	const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
	return xdgConfig ? join(xdgConfig, "rssctl") : join(homedir(), ".config", "rssctl");
}

export function getDefaultDataDir(): string {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	return xdgData ? join(xdgData, "rssctl") : join(homedir(), ".local", "share", "rssctl");
}

export function getDefaultConfigPath(): string {
	return process.env.RSSCTL_CONFIG?.trim() || join(getDefaultConfigDir(), "config.json");
}

export function getDefaultDbPath(): string {
	return process.env.RSSCTL_DB?.trim() || join(getDefaultDataDir(), "rss.db");
}

export function loadConfigFile(configPath = getDefaultConfigPath()): LocalConfig {
	if (!existsSync(configPath)) return {};
	try {
		const raw = readFileSync(configPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as LocalConfig;
	} catch {
		return {};
	}
}

export function saveConfigFile(patch: Partial<LocalConfig>, configPath = getDefaultConfigPath()): LocalConfig {
	const existing = loadConfigFile(configPath);
	const merged: LocalConfig = { ...existing };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		if (value === "" && (key === "syncUrl" || key === "syncToken" || key === "dbPath")) {
			delete merged[key as keyof LocalConfig];
		} else {
			(merged as Record<string, unknown>)[key] = value;
		}
	}
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(merged, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	return merged;
}

export function resolveConfig(overrides?: {
	configPath?: string;
	dbPath?: string;
	syncUrl?: string;
	syncToken?: string;
}): ResolvedConfig {
	const configPath = resolve(overrides?.configPath || getDefaultConfigPath());
	const fileCfg = loadConfigFile(configPath);

	const rawDbPath = overrides?.dbPath || process.env.RSSCTL_DB?.trim() || fileCfg.dbPath || getDefaultDbPath();
	const dbPath = rawDbPath === ":memory:" ? ":memory:" : resolve(rawDbPath);

	const rawSyncUrl = overrides?.syncUrl || process.env.RSSCTL_SYNC_URL?.trim() || fileCfg.syncUrl || "";
	const syncUrl = rawSyncUrl ? rawSyncUrl.replace(/\/+$/, "") : null;

	const rawSyncToken = overrides?.syncToken || process.env.RSSCTL_SYNC_TOKEN?.trim() || fileCfg.syncToken || "";
	const syncToken = rawSyncToken || null;

	const concurrency =
		typeof fileCfg.concurrency === "number" && fileCfg.concurrency >= 1 && fileCfg.concurrency <= 64
			? Math.floor(fileCfg.concurrency)
			: 20;

	const fetchTimeoutMs =
		typeof fileCfg.fetchTimeoutMs === "number" && fileCfg.fetchTimeoutMs >= 1000
			? Math.floor(fileCfg.fetchTimeoutMs)
			: 12_000;

	const defaultFulltextMode =
		fileCfg.defaultFulltextMode === "always" || fileCfg.defaultFulltextMode === "off"
			? fileCfg.defaultFulltextMode
			: "auto";

	return {
		configPath,
		dbPath,
		syncUrl,
		syncToken,
		concurrency,
		fetchTimeoutMs,
		defaultFulltextMode,
	};
}
