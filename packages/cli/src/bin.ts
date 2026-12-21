#!/usr/bin/env node

function checkNodeVersion(): void {
	const [majorStr, minorStr] = process.versions.node.split(".");
	const major = Number.parseInt(majorStr || "0", 10);
	const minor = Number.parseInt(minorStr || "0", 10);
	if (major < 22 || (major === 22 && minor < 5)) {
		console.error(
			`rssctl requires Node.js >= 22.5.0 (built-in node:sqlite). Current version: v${process.versions.node}`,
		);
		process.exit(1);
	}
}

// Silence Node's ExperimentalWarning for built-in node:sqlite so agent CLI stdout/stderr stays clean
const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
	const msg = typeof warning === "string" ? warning : warning?.message || "";
	const type = typeof args[0] === "string" ? args[0] : (warning as Error)?.name || "";
	if ((type === "ExperimentalWarning" || msg.includes("SQLite")) && /sqlite/i.test(msg)) {
		return;
	}
	return (originalEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

checkNodeVersion();

const { runCli } = await import("./index.js");
await runCli(process.argv);
