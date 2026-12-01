import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
	plugins: [
		react(),
		tailwindcss(),
		cloudflare({
			// Default local-only so `pnpm dev` starts immediately without OAuth.
			// Run `pnpm dev:remote` after `pnpm wrangler login` to invoke live Workers AI & Browser Run locally.
			remoteBindings: process.env.CF_REMOTE_BINDINGS === "true",
		}),
	],
	server: {
		port: 5173,
	},
});
