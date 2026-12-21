export const SKILL_MD = `---
name: rssctl
description: Use the local-first \`rssctl\` CLI to sync RSS/Newsletter feeds, triage unread articles with low token overhead, extract fulltext locally, search via SQLite FTS5, write back structured summaries/scores/tags, and publish daily or topic digests for the user's TUI reader.
---

# rssctl Agent Skill

\`rssctl\` is a local-first, CLI-first RSS & Newsletter reader. All feeds, articles, annotations, and digests live in a local SQLite database (\`~/.local/share/rssctl/rss.db\` by default, or pass \`--db <path>\`), with optional lightweight Cloudflare sync for subscriptions, read/star state, and Newsletter email inbox.

Always prefer \`--json\` (or \`--compact\` for human-scannable Markdown) to keep output structured and token-efficient.

## Standard Agent Workflows

### 0. First-Time Check / Bootstrap
\`\`\`bash
rssctl status --json
# If 0 feeds exist and user wants starter subscriptions:
rssctl init --starter --json
\`\`\`

### 1. Refresh & Low-Token Triage
\`\`\`bash
# Pull cloud subscriptions/newsletters (if configured) + fetch RSS locally
rssctl sync --json

# Triage unread unannotated long-form items from the last 24h (deduped, skip short blurbs/noisy feeds)
rssctl list --unread --unannotated --since 24h --min-words 300 --exclude-feed "V2EX,IT之家" --dedup --limit 40 --json
\`\`\`

### 2. Deep Read Selected Articles
Read full Markdown only for promising articles. Pass \`--full\` to trigger on-demand local Readability fulltext extraction when RSS only shipped a snippet, and \`--max-chars\` to budget context:
\`\`\`bash
rssctl read <id-prefix> --full --max-chars 12000 --json
\`\`\`

### 3. Write Back Annotations (Visible Immediately in TUI)
Write structured analysis back to SQLite so the user can browse scored/tagged picks in \`rssctl tui\` (key \`4\`):
\`\`\`bash
rssctl annotate <id-prefix> \\
  --title-zh "中文标题" \\
  --tldr "一句话核心结论" \\
  --score 5 \\
  --tags "ai,cloudflare,systems" \\
  --by "agent" \\
  --summary-file - <<'EOF'
- 核心观点 1
- 核心观点 2
EOF
\`\`\`

### 4. Publish a Daily / Topic Digest
Synthesize cross-article themes into a digest visible in \`rssctl tui\` (key \`d\`):
\`\`\`bash
rssctl digest save \\
  --title "2026-12-21 AI & 工程早报" \\
  --kind daily \\
  --articles "id1,id2,id3" \\
  --file - <<'EOF'
## 今日主线
...
EOF
\`\`\`

### 5. Search, Mark, and Maintain
\`\`\`bash
rssctl search "durable objects" --compact
rssctl mark <id1> <id2> --read --json
rssctl mark <id3> --star --json
rssctl prune --older-than 90d --json
\`\`\`

## Scoring Rubric
- \`5\`: Original deep engineering/research insight, major release, or directly actionable.
- \`4\`: High-signal analysis or tutorial worth reading in full.
- \`3\`: Useful update; TL;DR is usually sufficient.
- \`2\`: Repetitive news coverage or thin announcement.
- \`1\`: Clickbait, promotional, or low-value noise.
`;
