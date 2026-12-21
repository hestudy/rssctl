import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { type RssService, getMeta, setMeta } from "@rssctl/core";

declare const __RSSCTL_VERSION__: string | undefined;

function readFallbackVersion(): string {
	try {
		const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
		const parsed = JSON.parse(raw) as { version?: string };
		return parsed.version || "0.1.0";
	} catch {
		return "0.1.0";
	}
}

export const APP_VERSION: string =
	typeof __RSSCTL_VERSION__ === "string" && __RSSCTL_VERSION__.length > 0
		? __RSSCTL_VERSION__
		: readFallbackVersion();

export function compareSemver(a: string, b: string): number {
	const parse = (v: string) =>
		v
			.replace(/^v/i, "")
			.split("-")[0]
			.split(".")
			.map((n) => Number.parseInt(n, 10) || 0);
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

export interface UpdateCheckResult {
	currentVersion: string;
	latestVersion: string | null;
	updateAvailable: boolean;
	fromCache: boolean;
}

const CHECK_TTL_SEC = 24 * 3600;
const NPM_LATEST_URL = "https://registry.npmjs.org/rssctl/latest";

export async function fetchLatestNpmVersion(timeoutMs = 5000): Promise<string | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(NPM_LATEST_URL, {
			signal: controller.signal,
			headers: { Accept: "application/json" },
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { version?: string };
		return typeof data.version === "string" && data.version.trim() ? data.version.trim() : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export async function checkForUpdate(
	service?: RssService,
	options: { force?: boolean; timeoutMs?: number } = {},
): Promise<UpdateCheckResult> {
	const now = Math.floor(Date.now() / 1000);
	if (service && !options.force) {
		const lastChecked = Number(getMeta(service.db, "update_checked_at") || "0") || 0;
		const cachedLatest = getMeta(service.db, "update_latest_version");
		if (lastChecked > 0 && now - lastChecked < CHECK_TTL_SEC && cachedLatest) {
			return {
				currentVersion: APP_VERSION,
				latestVersion: cachedLatest,
				updateAvailable: compareSemver(cachedLatest, APP_VERSION) > 0,
				fromCache: true,
			};
		}
	}

	const latestVersion = await fetchLatestNpmVersion(options.timeoutMs ?? 5000);
	if (service && latestVersion) {
		setMeta(service.db, "update_checked_at", String(now));
		setMeta(service.db, "update_latest_version", latestVersion);
	}

	return {
		currentVersion: APP_VERSION,
		latestVersion,
		updateAvailable: Boolean(latestVersion && compareSemver(latestVersion, APP_VERSION) > 0),
		fromCache: false,
	};
}

export type PackageManagerKind = "npm" | "pnpm" | "bun";
export const PACKAGE_MANAGERS: readonly PackageManagerKind[] = ["npm", "pnpm", "bun"];

export function detectPackageManager(execPath = process.argv[1] || ""): PackageManagerKind {
	const lower = execPath.toLowerCase();
	if (lower.includes("pnpm")) return "pnpm";
	if (lower.includes(".bun") || lower.includes("/bun/")) return "bun";
	return "npm";
}

export function buildUpgradeCommand(manager: PackageManagerKind, targetVersion = "latest"): {
	cmd: string;
	args: string[];
	display: string;
} {
	const spec = `rssctl@${targetVersion}`;
	if (manager === "pnpm") {
		return { cmd: "pnpm", args: ["add", "-g", spec], display: `pnpm add -g ${spec}` };
	}
	if (manager === "bun") {
		return { cmd: "bun", args: ["add", "-g", spec], display: `bun add -g ${spec}` };
	}
	return { cmd: "npm", args: ["install", "-g", spec], display: `npm install -g ${spec}` };
}

export function executeUpgrade(
	manager: PackageManagerKind,
	targetVersion = "latest",
	options: { quiet?: boolean } = {},
): { ok: boolean; command: string; exitCode: number; error?: string } {
	const { cmd, args, display } = buildUpgradeCommand(manager, targetVersion);
	const res = spawnSync(cmd, args, {
		stdio: options.quiet ? "pipe" : "inherit",
		encoding: "utf8",
	});
	if (res.error) {
		return { ok: false, command: display, exitCode: 1, error: res.error.message };
	}
	if (res.status !== 0) {
		const errText = typeof res.stderr === "string" && res.stderr.trim() ? res.stderr.trim() : `Exited with code ${res.status}`;
		return { ok: false, command: display, exitCode: res.status ?? 1, error: errText };
	}
	return { ok: true, command: display, exitCode: 0 };
}

export function executeUpgradeAsync(
	manager: PackageManagerKind,
	targetVersion = "latest",
	options: { onOutput?: (line: string) => void } = {},
): Promise<{ ok: boolean; command: string; exitCode: number; error?: string; output: string }> {
	const { cmd, args, display } = buildUpgradeCommand(manager, targetVersion);
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stdoutChunks: string[] = [];
		const stderrChunks: string[] = [];
		let pendingLine = "";

		const handleChunk = (chunk: Buffer, target: string[]) => {
			const text = chunk.toString("utf8");
			target.push(text);
			if (options.onOutput) {
				pendingLine += text.replace(/\r/g, "\n");
				const parts = pendingLine.split("\n");
				pendingLine = parts.pop() ?? "";
				for (const line of parts) {
					const trimmed = line.trim();
					if (trimmed) options.onOutput(trimmed);
				}
			}
		};

		child.stdout?.on("data", (chunk: Buffer) => handleChunk(chunk, stdoutChunks));
		child.stderr?.on("data", (chunk: Buffer) => handleChunk(chunk, stderrChunks));

		child.on("error", (err) => {
			resolve({
				ok: false,
				command: display,
				exitCode: 1,
				error: err.message,
				output: `${stdoutChunks.join("")}${stderrChunks.join("")}`.trim(),
			});
		});

		child.on("close", (code) => {
			if (options.onOutput && pendingLine.trim()) {
				options.onOutput(pendingLine.trim());
			}
			const combined = `${stdoutChunks.join("")}${stderrChunks.join("")}`.trim();
			const stderrText = stderrChunks.join("").trim();
			const exitCode = code ?? 1;
			if (exitCode !== 0) {
				resolve({
					ok: false,
					command: display,
					exitCode,
					error: stderrText || `Exited with code ${exitCode}`,
					output: combined,
				});
				return;
			}
			resolve({
				ok: true,
				command: display,
				exitCode: 0,
				output: combined,
			});
		});
	});
}
