# cf-rss · 基于 Cloudflare 生态的个人 AI RSS & Newsletter 阅读器

单仓库、单 Worker 部署的个人全栈阅读器（React + Vite + Hono + Tailwind CSS），原生集成 Cloudflare **D1 + R2 + Workflows + Workers AI / AI Gateway + Browser Run + Email Routing + Workers Cache**。

## 核心特性

- **RSS / Atom / JSON Feed 订阅**：支持分批 Cron 定时拉取、`ETag` / `If-Modified-Since` 304 跳过、自适应抓取周期与错误指数退避、OPML 2.0 导入导出。
- **三级全文抓取**：RSS 原生正文判断 → 轻量 `fetch` + `linkedom` / Readability 提取 → **Cloudflare Browser Run**（原生 Worker Binding `env.BROWSER.quickAction("content")`）兜底渲染抓取。
- **AI 摘要 / 评分 / 按需双语翻译**：
  - 默认优先使用 **Workers AI 免费额度**，并支持在 Web UI 设置中一键切换至外部 OpenAI 兼容模型 / Cloudflare AI Gateway（如 DeepSeek、Gemini Flash）。
  - 入库自动生成中文标题、TL;DR、核心要点、标签与 1~5 推荐度评分；阅读时支持**按需 SSE 流式双语对照翻译**并缓存至 R2。
  - 支持每日定时生成 **Daily Digest（每日简报）**。
- **Newsletter 邮件转 RSS**：基于 **Cloudflare Email Routing + `email()` Worker + `postal-mime`**，将发往专属邮箱的 Newsletter 自动剥离 1×1 追踪像素、归档原始 `.eml` 至 R2、归类为虚拟订阅源并进入同一条 AI 摘要管线。
- **安全与体验**：基于流式 `HTMLRewriter` 的 XSS 清洗、HMAC 签名防盗链图片代理（配合 Cache API）、SQLite FTS5 全文搜索、三栏响应式 PWA 与键盘快捷键（`j/k/m/s/o/`）。

---

## 本地开发

```bash
# 1. 安装依赖
pnpm install

# 2. 初始化本地秘密变量（用于图片代理 HMAC 签名等）
cp .dev.vars.example .dev.vars

# 3. 执行本地 D1 数据库迁移
pnpm db:migrate:local

# 4. 启动本地前后端热更新（Vite + @cloudflare/vite-plugin workerd 运行时）
pnpm dev
```

打开浏览器访问 `http://localhost:5173`：
- 点击左上角 `+` 添加任意 RSS 源，或点击左下角 `OPML` 批量导入。
- 点击左下角 `设置 & 邮件` → **发送一封测试 Newsletter**，可直接在本地联调完整的邮件解析 + R2 归档 + 虚拟源入库流程。

---

## 生产部署到 Cloudflare

### 1. 创建 D1 数据库与 R2 存储桶

```bash
pnpm wrangler login
pnpm wrangler d1 create cf-rss-db
pnpm wrangler r2 bucket create cf-rss-content
```

将命令输出的 `database_id` 填入 `wrangler.jsonc` 中的 `d1_databases[0].database_id`，然后执行远程迁移：

```bash
pnpm db:migrate:remote
```

### 2. 配置 Secrets

```bash
# 必填：图片代理 URL HMAC 签名密钥（随便生成一段随机字符串）
pnpm wrangler secret put IMAGE_PROXY_SECRET

# 可选：若后续在设置里切换到外部 OpenAI 兼容模型 / AI Gateway
pnpm wrangler secret put EXTERNAL_AI_API_KEY
```

### 3. 构建并部署

```bash
pnpm run deploy
```

### 4. 配置自定义域名、Cloudflare Access 与 Email Routing

1. **自定义域名**：在 Cloudflare Dashboard → Workers & Pages → `cf-rss` → Settings → Domains & Routes 绑定你的域名（如 `rss.yourdomain.com`）。
2. **个人零代码登录保护（Cloudflare Access）**：在 Cloudflare Zero Trust → Access → Applications 新增 Self-hosted 应用指向 `rss.yourdomain.com`，策略仅放行你自己的邮箱即可，无需任何用户系统代码。
3. **Newsletter 邮件转 RSS（Email Routing）**：
   - 在域名 Dashboard 开启 **Email Routing**。
   - 新增路由规则（如 `news@yourdomain.com` 或 Catch-all），Action 选择 **Send to a Worker** → 选择 `cf-rss`。
   - 以后订阅任何 Newsletter 时填写该邮箱即可自动进入阅读器（连同首次订阅确认邮件也能在阅读器里直接点开确认）。
4. **Workers Paid 升级建议**：开发验证阶段 Free 套餐即可跑通；当订阅源接近 100~200 个且开启高频全文抓取/邮件解析时，建议升级 Workers Paid（\$5/月）以解除 Free 套餐单次 10ms CPU 时间限制。
