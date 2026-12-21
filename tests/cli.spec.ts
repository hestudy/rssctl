import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_BIN = resolve(process.cwd(), "packages/cli/dist/index.js");

function runCli(args: string[], input?: string): string {
	// Notice: no --no-warnings flag needed; bin.ts suppresses SQLite ExperimentalWarning automatically
	return execFileSync(process.execPath, [CLI_BIN, ...args], {
		encoding: "utf8",
		input,
	});
}

describe("rssctl CLI binary (standalone bundle)", () => {
	let tempDir: string;
	let dbPath: string;
	let cfgPath: string;

	beforeAll(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rssctl-cli-test-"));
		dbPath = join(tempDir, "test.db");
		cfgPath = join(tempDir, "config.json");
	});

	afterAll(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("exposes Agent Quickstart in --help, falls back to help when non-TTY, and prints embedded SKILL.md via `skill`", () => {
		const help = runCli(["--help"]);
		expect(help).toContain("Agent Quickstart");
		expect(help).toContain("rssctl skill");
		expect(help).toContain("rssctl upgrade");

		// Bare `rssctl` in non-TTY (piped/Agent) gracefully outputs help instead of hanging in TUI
		const bareOut = runCli([]);
		expect(bareOut).toContain("Usage: rssctl");

		const skillStdout = runCli(["skill"]);
		expect(skillStdout).toContain("name: rssctl");
		expect(skillStdout).toContain("rssctl annotate");

		const skillTargetDir = join(tempDir, "exported-skill");
		const writeRes = JSON.parse(runCli(["--json", "skill", "--write", skillTargetDir]));
		expect(writeRes.ok).toBe(true);
		expect(existsSync(join(skillTargetDir, "SKILL.md"))).toBe(true);
		expect(readFileSync(join(skillTargetDir, "SKILL.md"), "utf8")).toContain("name: rssctl");

		const upgradeCheck = JSON.parse(
			runCli(["--db", dbPath, "--config", cfgPath, "--json", "upgrade", "--check"]),
		);
		expect(typeof upgradeCheck.currentVersion).toBe("string");
		expect(typeof upgradeCheck.updateAvailable).toBe("boolean");
		expect(["npm", "pnpm", "bun"]).toContain(upgradeCheck.manager);
	});

	it("bootstraps via `init --starter`, supports status, digest save/list, and prune with clean JSON output", () => {
		const initOut = JSON.parse(runCli(["--db", dbPath, "--config", cfgPath, "--json", "init", "--starter"]));
		expect(initOut.ok).toBe(true);
		expect(initOut.starterImported).toBe(true);
		expect(initOut.imported).toBeGreaterThan(200);

		const statusOut = JSON.parse(runCli(["--db", dbPath, "--config", cfgPath, "--json", "status"]));
		expect(statusOut.feeds).toBe(initOut.imported);
		expect(statusOut.syncConfigured).toBe(false);

		const savedDigest = JSON.parse(
			runCli(
				[
					"--db",
					dbPath,
					"--config",
					cfgPath,
					"--json",
					"digest",
					"save",
					"--title",
					"Morning Brief",
					"--kind",
					"daily",
					"--file",
					"-",
				],
				"## Highlights\n- Local-first CLI-first RSS works!",
			),
		);
		expect(savedDigest.title).toBe("Morning Brief");

		const digestList = JSON.parse(runCli(["--db", dbPath, "--config", cfgPath, "--json", "digest", "list"]));
		expect(digestList.count).toBe(1);
		expect(digestList.digests[0].title).toBe("Morning Brief");

		const pruneOut = JSON.parse(runCli(["--db", dbPath, "--config", cfgPath, "--json", "prune"]));
		expect(pruneOut.deletedArticles).toBe(0);
	});
});
