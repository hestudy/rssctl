import { chmodSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");
const repoRoot = resolve(pkgRoot, "../..");
const distDir = resolve(pkgRoot, "dist");
const pkg = JSON.parse(readFileSync(resolve(pkgRoot, "package.json"), "utf8"));

rmSync(distDir, { recursive: true, force: true });

await build({
	entryPoints: {
		index: resolve(pkgRoot, "src/bin.ts"),
	},
	outdir: distDir,
	bundle: true,
	splitting: true,
	format: "esm",
	platform: "node",
	target: "node22",
	jsx: "automatic",
	sourcemap: true,
	define: {
		__RSSCTL_VERSION__: JSON.stringify(pkg.version),
	},
	// Inline workspace packages (@rssctl/core, @rssctl/shared); keep published npm runtime deps external
	external: [
		"@mozilla/readability",
		"commander",
		"fast-xml-parser",
		"ink",
		"linkedom",
		"postal-mime",
		"react",
		"react/*",
		"node:*",
	],
});

chmodSync(resolve(distDir, "index.js"), 0o755);
copyFileSync(resolve(repoRoot, "README.md"), resolve(pkgRoot, "README.md"));
console.log(`Built standalone rssctl@${pkg.version} into packages/cli/dist`);
