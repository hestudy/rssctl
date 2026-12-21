import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@rssctl/shared": resolve(__dirname, "packages/shared/src/index.ts"),
			"@rssctl/core": resolve(__dirname, "packages/core/src/index.ts"),
		},
	},
	test: {
		include: ["tests/**/*.spec.ts"],
	},
});
