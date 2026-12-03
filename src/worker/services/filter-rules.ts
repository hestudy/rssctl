import type {
	FilterRule,
	FilterRuleAction,
	FilterRuleField,
	FilterRuleMatchType,
	FilterRuleScope,
} from "../../shared/types";

export interface FilterCandidate {
	title: string;
	contentText: string;
	author?: string | null;
	url?: string | null;
}

export interface FilterContext {
	feedId: string;
	folderId?: string | null;
}

export interface FilterEvaluationResult {
	action: FilterRuleAction | null;
	rule: FilterRule | null;
}

export const MAX_RULE_PATTERN_LENGTH = 300;

export function validateRulePattern(
	matchType: FilterRuleMatchType,
	rawPattern: string,
): { ok: true; pattern: string } | { ok: false; error: string } {
	const pattern = rawPattern.trim();
	if (!pattern) {
		return { ok: false, error: "匹配规则内容不能为空" };
	}
	if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
		return { ok: false, error: `规则长度不能超过 ${MAX_RULE_PATTERN_LENGTH} 字符` };
	}
	if (matchType === "regex") {
		try {
			new RegExp(pattern, "i");
		} catch (err) {
			return {
				ok: false,
				error: `正则表达式无效：${err instanceof Error ? err.message : String(err)}`,
			};
		}
	} else {
		const keywords = splitKeywords(pattern);
		if (keywords.length === 0) {
			return { ok: false, error: "请至少填写一个有效关键词" };
		}
	}
	return { ok: true, pattern };
}

export function splitKeywords(pattern: string): string[] {
	return pattern
		.split(/[|｜,，\n]+/)
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
}

function getFieldText(field: FilterRuleField, candidate: FilterCandidate): string {
	switch (field) {
		case "title":
			return candidate.title || "";
		case "content":
			return candidate.contentText || "";
		case "author":
			return candidate.author || "";
		case "url":
			return candidate.url || "";
		case "any":
		default:
			return [candidate.title, candidate.author, candidate.url, candidate.contentText].filter(Boolean).join("\n");
	}
}

export function ruleAppliesToContext(rule: FilterRule, context: FilterContext): boolean {
	if (rule.is_enabled !== 1) return false;
	if (rule.scope === "global") return true;
	if (rule.scope === "feed") return Boolean(rule.target_id && rule.target_id === context.feedId);
	if (rule.scope === "folder") return Boolean(rule.target_id && context.folderId && rule.target_id === context.folderId);
	return false;
}

export function matchSingleRule(rule: FilterRule, candidate: FilterCandidate): boolean {
	const haystack = getFieldText(rule.field, candidate);
	if (!haystack) return false;

	if (rule.match_type === "regex") {
		try {
			return new RegExp(rule.pattern, "i").test(haystack);
		} catch {
			return false;
		}
	}

	const lowerHaystack = haystack.toLowerCase();
	const keywords = splitKeywords(rule.pattern);
	return keywords.some((kw) => lowerHaystack.includes(kw));
}

/**
 * Evaluates all active filter rules against an incoming article.
 * Boost rules always take precedence over mute rules so critical topics are never lost.
 */
export function evaluateFilterRules(
	rules: FilterRule[],
	candidate: FilterCandidate,
	context: FilterContext,
): FilterEvaluationResult {
	let matchedMute: FilterRule | null = null;

	for (const rule of rules) {
		if (!ruleAppliesToContext(rule, context)) continue;
		if (!matchSingleRule(rule, candidate)) continue;

		if (rule.action === "boost") {
			return { action: "boost", rule };
		}
		if (rule.action === "mute" && !matchedMute) {
			matchedMute = rule;
		}
	}

	if (matchedMute) {
		return { action: "mute", rule: matchedMute };
	}

	return { action: null, rule: null };
}

export async function loadActiveFilterRules(env: Env): Promise<FilterRule[]> {
	const { results } = await env.DB.prepare(
		`SELECT * FROM filter_rules
		 WHERE is_enabled = 1
		 ORDER BY CASE WHEN action = 'boost' THEN 0 ELSE 1 END ASC, created_at ASC`,
	).all<FilterRule>();
	return results;
}

export async function incrementRuleMatchCounts(env: Env, counts: Map<string, number>): Promise<void> {
	if (counts.size === 0) return;
	const now = Math.floor(Date.now() / 1000);
	const statements: D1PreparedStatement[] = [];
	for (const [ruleId, delta] of counts.entries()) {
		if (delta <= 0) continue;
		statements.push(
			env.DB.prepare("UPDATE filter_rules SET match_count = match_count + ?, updated_at = ? WHERE id = ?").bind(
				delta,
				now,
				ruleId,
			),
		);
	}
	if (statements.length > 0) {
		await env.DB.batch(statements);
	}
}

export interface RetroactiveApplyResult {
	scanned: number;
	muted: number;
	boosted: number;
}

/**
 * Retroactively evaluates enabled rules against recent articles (default last 7 days)
 * so users see immediate impact after adding or editing rules.
 */
export async function applyFilterRulesToRecentArticles(env: Env, days = 7): Promise<RetroactiveApplyResult> {
	const rules = await loadActiveFilterRules(env);
	if (rules.length === 0) {
		return { scanned: 0, muted: 0, boosted: 0 };
	}

	const now = Math.floor(Date.now() / 1000);
	const cutoff = now - Math.min(30, Math.max(1, days)) * 86400;

	const { results: rows } = await env.DB.prepare(
		`SELECT a.id, a.feed_id, f.folder_id, a.title, a.excerpt, a.author, a.url,
			a.is_muted, a.is_boosted, a.is_starred, a.matched_rule_id
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 WHERE a.published_at >= ?
		 ORDER BY a.published_at DESC
		 LIMIT 1000`,
	)
		.bind(cutoff)
		.all<{
			id: string;
			feed_id: string;
			folder_id: string | null;
			title: string;
			excerpt: string;
			author: string | null;
			url: string | null;
			is_muted: number;
			is_boosted: number;
			is_starred: number;
			matched_rule_id: string | null;
		}>();

	const statements: D1PreparedStatement[] = [];
	const ruleHits = new Map<string, number>();
	let muted = 0;
	let boosted = 0;

	for (const row of rows) {
		const evalResult = evaluateFilterRules(
			rules,
			{
				title: row.title,
				contentText: row.excerpt || "",
				author: row.author,
				url: row.url,
			},
			{ feedId: row.feed_id, folderId: row.folder_id },
		);

		if (evalResult.action === "boost" && evalResult.rule) {
			if (row.is_boosted !== 1 || row.is_muted !== 0) {
				statements.push(
					env.DB.prepare(
						"UPDATE articles SET is_boosted = 1, is_muted = 0, matched_rule_id = ? WHERE id = ?",
					).bind(evalResult.rule.id, row.id),
				);
				boosted++;
				ruleHits.set(evalResult.rule.id, (ruleHits.get(evalResult.rule.id) ?? 0) + 1);
			}
		} else if (evalResult.action === "mute" && evalResult.rule) {
			// Never retroactively mute starred articles
			if (row.is_starred === 1) continue;
			if (row.is_muted !== 1) {
				statements.push(
					env.DB.prepare(
						`UPDATE articles SET
							is_muted = 1,
							is_boosted = 0,
							is_read = 1,
							read_at = COALESCE(read_at, ?),
							ai_status = CASE WHEN ai_status = 'pending' THEN 'skipped' ELSE ai_status END,
							matched_rule_id = ?
						 WHERE id = ?`,
					).bind(now, evalResult.rule.id, row.id),
				);
				muted++;
				ruleHits.set(evalResult.rule.id, (ruleHits.get(evalResult.rule.id) ?? 0) + 1);
			}
		}
	}

	// Execute in chunks of 100 statements to stay well within D1 batch limits
	for (let i = 0; i < statements.length; i += 100) {
		await env.DB.batch(statements.slice(i, i + 100));
	}
	await incrementRuleMatchCounts(env, ruleHits);

	return { scanned: rows.length, muted, boosted };
}

export function isValidRuleAction(val: unknown): val is FilterRuleAction {
	return val === "mute" || val === "boost";
}

export function isValidRuleScope(val: unknown): val is FilterRuleScope {
	return val === "global" || val === "folder" || val === "feed";
}

export function isValidRuleField(val: unknown): val is FilterRuleField {
	return val === "title" || val === "content" || val === "author" || val === "url" || val === "any";
}

export function isValidRuleMatchType(val: unknown): val is FilterRuleMatchType {
	return val === "keyword" || val === "regex";
}
