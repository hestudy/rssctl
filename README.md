# rssctl · Local-First & Agent-First RSS CLI / TUI

面向 **AI Agent + 终端用户** 的本地优先、零侵入 RSS & Newsletter 阅读器：

- **纯本地高性能**：基于 Node.js 内置 `node:sqlite`（WAL + FTS5，无 C++ 编译），20 并发拉取 RSS / Atom / JSON Feed（支持 ETag/304）、按需本地 Readability 全文提取、干净 Markdown 输出，239 个源 4,700+ 篇文章不到 8 秒完成冷启动。
- **纯 CLI-First，对所有 AI Agent 零配置开箱即用**：
  - 无需折腾各家差异化的 MCP 配置，平时 **0 上下文 Token 税**；
  - `rssctl --help` 自带 *Agent Quickstart*，`rssctl skill` 只读输出完整工作流（绝不偷偷写入你的 `~/.claude` / `~/.codex` / `~/.gemini`）；
  - 内建 `--json`、`--compact`、`--min-words`、`--exclude-feed`、`--dedup` 与 stdin 管道，支持 Agent 回写 `annotate`（TL;DR / 评分 / 标签 / 摘要）与 `digest`（每日/专题简报）。
- **交互式终端阅读器（`rssctl tui`）**：基于 Ink 的双栏 TUI，直接查看 Agent 筛好、打好分、总结好的内容流与简报。
- **可选的极薄 Cloudflare 同步层（`apps/sync-worker`，~18.7 KiB gzip）**：不配云端也能 100% 本地使用；需要多台电脑同步订阅与已读/收藏状态，或用 **Cloudflare Email Routing** 接收 Newsletter 邮件时，2 分钟即可部署到自己的 Cloudflare Free 账号。

> 注：旧版全栈 Cloudflare Web + Workers AI 架构已完整归档在 `archive/web-v1` 分支。

---

## 快速安装与使用（需要 Node.js >= 22.5）

### 零侵入试用（不安装全局包、无后台守护进程）

```bash
# 直接启动交互式 TUI（首次运行会自动弹出傻瓜式欢迎引导，一键导入 239 个精选源并抓取）
npx rssctl
```

### 全局安装与一键升级

```bash
npm i -g rssctl
# 直接运行进入 TUI
rssctl

# 随时检查或升级到最新版
rssctl upgrade --check
rssctl upgrade
```

数据仅存于 `~/.config/rssctl/config.json` 与 `~/.local/share/rssctl/rss.db`（也可通过 `--db <path>` 或 `RSSCTL_DB` 放到任意目录），删除即可彻底无残留。

---

## 给 AI Agent 使用（零配置）

所有终端 Agent（Claude Code / Codex / OpenCode / Antigravity / Cursor）无需安装任何插件，只要你提到 `rssctl`，Agent 运行 `rssctl --help` 或 `rssctl skill` 即可完整掌握工作流：

```bash
# 查看内置 Agent 工作流指南（纯只读 stdout）
rssctl skill

# 如需显式导出 SKILL.md 到指定技能目录（CLI 绝不自动扫描或写入用户目录）
rssctl skill --write ~/.claude/skills/rssctl

# Agent 低 Token 初筛：跳过短快讯、排除高频噪音源、轻量跨源去重
rssctl list --unread --unannotated --since 24h --min-words 300 --exclude-feed "V2EX,IT之家" --dedup --json

# 按需本地提取全文并输出带章节大纲预算的 Markdown
rssctl read <id-prefix> --full --max-chars 12000 --json

# Agent 写回摘要、评分、标签（TUI 按 4 按评分查看，按 R 实时重载）
rssctl annotate <id-prefix> \
  --title-zh "中文标题" \
  --tldr "一句话核心总结" \
  --score 5 \
  --tags "ai,infra" \
  --summary-file - <<'EOF'
- 核心观点 1
- 核心观点 2
EOF

# Agent 写入每日/专题简报（TUI 按 d 查看）
rssctl digest save --title "2026-12-21 早报" --kind daily --file ./digest.md

# 本地 SQLite FTS5 全文搜索 & 定期清理压缩
rssctl search "Cloudflare" --compact
rssctl prune --older-than 90d
```

---

## 可选：部署极薄 Cloudflare 同步层（多机同步 + Newsletter 邮件收件箱）

如果你希望多台电脑同步订阅源/已读收藏状态，或把 Newsletter 邮件自动转入本地阅读库：

```bash
cd apps/sync-worker

# 1. 创建 D1 数据库（把输出的 database_id 填入 wrangler.jsonc）与可选 R2 桶
npx wrangler d1 create rssctl-sync-db
npx wrangler r2 bucket create rssctl-inbox

# 2. 初始化云端同步表与鉴权密钥
npx wrangler d1 migrations apply rssctl-sync-db --remote
npx wrangler secret put SYNC_API_TOKEN

# 3. 部署 Worker（~18.7 KiB gzip，轻松跑在 Free 套餐）
npx wrangler deploy
```

然后在本机绑定同步地址与 Token：

```bash
rssctl config set --sync-url https://rssctl-sync.<your-subdomain>.workers.dev --sync-token <你的 SYNC_API_TOKEN>
rssctl sync
```

---

## TUI 快捷键

| 按键 | 功能 |
| :--- | :--- |
| `j` / `k` / `↑` / `↓` | 上下选择文章 / 订阅源 / 日报 |
| `J` / `K` / `Space` | 滚动右侧阅读区 |
| `1` / `2` / `3` / `4` | 切换视图：未读 / 全部 / 收藏 / 已标注（按评分排序） |
| `d` / `f` | 切换至 Agent 日报列表 / 订阅源列表 |
| `m` / `s` / `e` | 切换已读 / 收藏 / 归档 |
| `g` | 对当前文章触发本机 Readability 全文提取 |
| `a` | 在 TUI 内直接粘贴 URL 添加新订阅源 |
| `c` | 打开 Cloudflare 云同步配置面板（测试连接 / 保存并同步 / 清除配置） |
| `u` | 打开版本检查与一键升级面板（支持切换 npm / pnpm / bun） |
| `r` | 执行同步（云端同步 + 邮件拉取 + 本地抓源） |
| `R` | 重新加载本地 SQLite（立刻看到 Agent 刚写入的标注与日报） |
| `/` / `Esc` | FTS5 全文搜索 / 清除筛选 |
| `q` | 退出 |

---

## 本地开发与发版

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

发版由 `.github/workflows/release.yml` 自动驱动：推送 `v*` tag（如 `git tag v0.1.0 && git push --tags`）后自动运行测试、单包打包、通过 npm Trusted Publishing（OIDC）发布 `rssctl` 并创建 GitHub Release。
