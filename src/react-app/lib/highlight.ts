import type { HLJSApi, LanguageFn } from "highlight.js";

export type SupportedCodeLanguage =
	| "typescript"
	| "javascript"
	| "python"
	| "rust"
	| "go"
	| "bash"
	| "shell"
	| "json"
	| "css"
	| "scss"
	| "xml"
	| "sql"
	| "yaml"
	| "cpp"
	| "c"
	| "csharp"
	| "java"
	| "kotlin"
	| "swift"
	| "php"
	| "ruby"
	| "markdown"
	| "diff"
	| "dockerfile"
	| "ini"
	| "plaintext";

type LanguageLoader = () => Promise<{ default: LanguageFn }>;

const LANGUAGE_LOADERS: Record<SupportedCodeLanguage, LanguageLoader> = {
	typescript: () => import("highlight.js/lib/languages/typescript"),
	javascript: () => import("highlight.js/lib/languages/javascript"),
	python: () => import("highlight.js/lib/languages/python"),
	rust: () => import("highlight.js/lib/languages/rust"),
	go: () => import("highlight.js/lib/languages/go"),
	bash: () => import("highlight.js/lib/languages/bash"),
	shell: () => import("highlight.js/lib/languages/shell"),
	json: () => import("highlight.js/lib/languages/json"),
	css: () => import("highlight.js/lib/languages/css"),
	scss: () => import("highlight.js/lib/languages/scss"),
	xml: () => import("highlight.js/lib/languages/xml"),
	sql: () => import("highlight.js/lib/languages/sql"),
	yaml: () => import("highlight.js/lib/languages/yaml"),
	cpp: () => import("highlight.js/lib/languages/cpp"),
	c: () => import("highlight.js/lib/languages/c"),
	csharp: () => import("highlight.js/lib/languages/csharp"),
	java: () => import("highlight.js/lib/languages/java"),
	kotlin: () => import("highlight.js/lib/languages/kotlin"),
	swift: () => import("highlight.js/lib/languages/swift"),
	php: () => import("highlight.js/lib/languages/php"),
	ruby: () => import("highlight.js/lib/languages/ruby"),
	markdown: () => import("highlight.js/lib/languages/markdown"),
	diff: () => import("highlight.js/lib/languages/diff"),
	dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
	ini: () => import("highlight.js/lib/languages/ini"),
	plaintext: () => import("highlight.js/lib/languages/plaintext"),
};

/**
 * Sub-language dependencies declared by highlight.js grammars so embedded blocks
 * (e.g., bash inside shell/dockerfile, xml inside markdown/tsx, css/js inside html) work cleanly.
 */
const LANGUAGE_DEPS: Partial<Record<SupportedCodeLanguage, SupportedCodeLanguage[]>> = {
	shell: ["bash"],
	dockerfile: ["bash"],
	markdown: ["xml"],
	yaml: ["ruby"],
	xml: ["css", "javascript"],
	typescript: ["xml", "css"],
	javascript: ["xml", "css"],
};

const LANGUAGE_ALIASES: Record<string, SupportedCodeLanguage> = {
	// TypeScript
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	typescript: "typescript",
	// JavaScript
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	javascript: "javascript",
	// Python
	py: "python",
	py3: "python",
	python: "python",
	python3: "python",
	// Rust
	rs: "rust",
	rust: "rust",
	// Go
	go: "go",
	golang: "go",
	// Bash / Shell
	sh: "bash",
	zsh: "bash",
	bash: "bash",
	shell: "shell",
	console: "shell",
	shellsession: "shell",
	// JSON
	json: "json",
	jsonc: "json",
	json5: "json",
	// CSS / SCSS
	css: "css",
	scss: "scss",
	sass: "scss",
	// XML / HTML / SVG
	xml: "xml",
	html: "xml",
	htm: "xml",
	xhtml: "xml",
	svg: "xml",
	rss: "xml",
	atom: "xml",
	plist: "xml",
	// SQL
	sql: "sql",
	mysql: "sql",
	postgres: "sql",
	postgresql: "sql",
	sqlite: "sql",
	// YAML
	yml: "yaml",
	yaml: "yaml",
	// C / C++
	c: "c",
	h: "c",
	cpp: "cpp",
	"c++": "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	hh: "cpp",
	// C#
	csharp: "csharp",
	"c#": "csharp",
	cs: "csharp",
	dotnet: "csharp",
	// Java / Kotlin / Swift
	java: "java",
	kotlin: "kotlin",
	kt: "kotlin",
	kts: "kotlin",
	swift: "swift",
	// PHP / Ruby
	php: "php",
	rb: "ruby",
	ruby: "ruby",
	// Markdown
	md: "markdown",
	mkd: "markdown",
	mkdown: "markdown",
	markdown: "markdown",
	// Diff
	diff: "diff",
	patch: "diff",
	// Dockerfile
	docker: "dockerfile",
	dockerfile: "dockerfile",
	// INI / TOML / Config
	ini: "ini",
	toml: "ini",
	cfg: "ini",
	conf: "ini",
	env: "ini",
	// Plaintext
	plain: "plaintext",
	plaintext: "plaintext",
	text: "plaintext",
	txt: "plaintext",
};

const AUTO_DETECT_LANGUAGES: SupportedCodeLanguage[] = [
	"typescript",
	"javascript",
	"python",
	"rust",
	"go",
	"bash",
	"json",
	"css",
	"xml",
	"sql",
	"yaml",
	"diff",
];

const MAX_HIGHLIGHT_CHARS = 120_000;
const MAX_AUTO_HIGHLIGHT_CHARS = 24_000;
const AUTO_DETECT_MIN_RELEVANCE = 5;

let hljsCorePromise: Promise<HLJSApi> | null = null;
const registeredLanguages = new Set<SupportedCodeLanguage>();
const languageLoadPromises = new Map<SupportedCodeLanguage, Promise<void>>();

/**
 * Normalizes a raw language token or CSS class string (e.g. `"language-tsx"`, `"py"`, `"c++"`)
 * into a canonical supported highlight.js language name, or `null` if unsupported.
 */
export function normalizeCodeLanguage(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;

	// Handle full class strings like "language-ts hljs" or "lang-c++"
	const prefixedMatch = trimmed.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/i);
	if (prefixedMatch) {
		const token = prefixedMatch[1].toLowerCase();
		return LANGUAGE_ALIASES[token] ?? null;
	}

	// Handle bare tokens or whitespace-separated class lists
	if (LANGUAGE_ALIASES[trimmed]) {
		return LANGUAGE_ALIASES[trimmed];
	}

	for (const part of trimmed.split(/\s+/)) {
		if (LANGUAGE_ALIASES[part]) {
			return LANGUAGE_ALIASES[part];
		}
	}

	return null;
}

async function loadHljsCore(): Promise<HLJSApi> {
	if (!hljsCorePromise) {
		hljsCorePromise = import("highlight.js/lib/core").then((mod) => mod.default);
	}
	return hljsCorePromise;
}

function collectLanguagesWithDeps(roots: Iterable<SupportedCodeLanguage>): SupportedCodeLanguage[] {
	const collected = new Set<SupportedCodeLanguage>();
	const queue = Array.from(roots);
	while (queue.length > 0) {
		const lang = queue.shift()!;
		if (collected.has(lang)) continue;
		collected.add(lang);
		const deps = LANGUAGE_DEPS[lang];
		if (deps) {
			for (const dep of deps) {
				if (!collected.has(dep)) queue.push(dep);
			}
		}
	}
	return Array.from(collected);
}

async function loadSingleLanguage(hljs: HLJSApi, lang: SupportedCodeLanguage): Promise<void> {
	if (registeredLanguages.has(lang)) return;

	const pending = languageLoadPromises.get(lang);
	if (pending) return pending;

	const task = LANGUAGE_LOADERS[lang]()
		.then((mod) => {
			if (!registeredLanguages.has(lang)) {
				hljs.registerLanguage(lang, mod.default);
				registeredLanguages.add(lang);
			}
		})
		.catch((err) => {
			languageLoadPromises.delete(lang);
			throw err;
		});

	languageLoadPromises.set(lang, task);
	return task;
}

function extractBlockLanguage(codeEl: HTMLElement): SupportedCodeLanguage | null {
	const preEl = codeEl.parentElement;
	const candidates = [
		codeEl.getAttribute("data-lang"),
		codeEl.className,
		preEl?.getAttribute("data-lang"),
		preEl?.className,
	];

	for (const candidate of candidates) {
		const normalized = normalizeCodeLanguage(candidate);
		if (normalized) {
			return normalized as SupportedCodeLanguage;
		}
	}
	return null;
}

function countNonEmptyLines(text: string): number {
	let count = 0;
	for (const line of text.split(/\r?\n/)) {
		if (line.trim().length > 0) {
			count++;
			if (count >= 2) return count;
		}
	}
	return count;
}

/**
 * Lazily loads highlight.js core + only the languages needed by `<pre><code>` blocks
 * inside `container`, then applies syntax highlighting idempotently (`data-hljs-done="1"`).
 *
 * Initial bundle size is unaffected until a container actually has unhighlighted code blocks.
 */
export async function highlightCodeBlocks(container: HTMLElement): Promise<void> {
	const codeElements = Array.from(container.querySelectorAll<HTMLElement>("pre code")).filter(
		(el) => el.dataset.hljsDone !== "1",
	);
	if (codeElements.length === 0) return;

	interface HighlightPlan {
		el: HTMLElement;
		rawText: string;
		explicitLang: SupportedCodeLanguage | null;
		shouldAutoDetect: boolean;
	}

	const plans: HighlightPlan[] = [];
	const languagesToLoad = new Set<SupportedCodeLanguage>();
	let needsAutoDetect = false;

	for (const el of codeElements) {
		const rawText = el.textContent ?? "";
		if (!rawText.trim() || rawText.length > MAX_HIGHLIGHT_CHARS) {
			el.dataset.hljsDone = "1";
			continue;
		}

		const explicitLang = extractBlockLanguage(el);
		if (explicitLang === "plaintext") {
			el.classList.add("hljs");
			el.dataset.hljsLang = "plaintext";
			el.dataset.hljsDone = "1";
			continue;
		}

		if (explicitLang) {
			languagesToLoad.add(explicitLang);
			plans.push({ el, rawText, explicitLang, shouldAutoDetect: false });
			continue;
		}

		// No explicit language class: auto-detect only on multi-line blocks of reasonable size
		if (rawText.length <= MAX_AUTO_HIGHLIGHT_CHARS && countNonEmptyLines(rawText) >= 2) {
			needsAutoDetect = true;
			plans.push({ el, rawText, explicitLang: null, shouldAutoDetect: true });
		} else {
			el.dataset.hljsDone = "1";
		}
	}

	if (plans.length === 0) return;

	if (needsAutoDetect) {
		for (const lang of AUTO_DETECT_LANGUAGES) {
			languagesToLoad.add(lang);
		}
	}

	const hljs = await loadHljsCore();
	const allLanguages = collectLanguagesWithDeps(languagesToLoad);
	await Promise.all(allLanguages.map((lang) => loadSingleLanguage(hljs, lang)));

	for (const plan of plans) {
		const { el, rawText, explicitLang, shouldAutoDetect } = plan;
		// Skip if element was unmounted or already highlighted while async imports resolved
		if (!el.isConnected || el.dataset.hljsDone === "1") continue;

		try {
			if (explicitLang && registeredLanguages.has(explicitLang)) {
				const result = hljs.highlight(rawText, {
					language: explicitLang,
					ignoreIllegals: true,
				});
				el.innerHTML = result.value;
				el.classList.add("hljs");
				el.dataset.hljsLang = explicitLang;
			} else if (shouldAutoDetect) {
				const result = hljs.highlightAuto(rawText, AUTO_DETECT_LANGUAGES);
				const secondRelevance = result.secondBest?.relevance ?? 0;
				const hasConfidentMatch =
					Boolean(result.language) &&
					result.relevance >= AUTO_DETECT_MIN_RELEVANCE &&
					(result.relevance >= 7 || result.relevance > secondRelevance);

				if (hasConfidentMatch && result.language) {
					el.innerHTML = result.value;
					el.classList.add("hljs");
					el.dataset.hljsLang = result.language;
					el.dataset.hljsAuto = "1";
				}
			}
		} catch {
			// Preserve original textContent safely if grammar throws on malformed input
		} finally {
			el.dataset.hljsDone = "1";
		}
	}
}
