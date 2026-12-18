# 部署到 Cloudflare Workers（真正上线版）

这个目录是可以在 Cloudflare 上长期运行的版本：

- **Workers**：承接 `/api/*` 和页面路由（`src/worker.js`）
- **Workers 静态资源**：直接托管 `public/` 里的页面
- **KV**：保存订单（绑定名 `ORDERS`），不依赖本机文件
- 上游 API Key 和管理员密码用 **Secret** 保存，不写进代码

> 为什么原来的 `sms-order-web` 不能直接传 GitHub / 连 Cloudflare Pages？
> 因为它是带 `server.js` 的 Node 服务，用本地文件 `data/orders.json` 存订单；Pages 只能放静态文件，Workers 也不允许直接读写本地磁盘，所以必须换成这个目录的版本。

## 上线前必做（重要）

之前公开 GitHub 仓库里的 `config.json` 已经泄露了 API Key 和默认管理员密码：

1. 立刻登录接码平台后台，**重置/重新生成 API Key**，旧 Key 作废。
2. 把 GitHub 上的 `caizhuangwei299/endless` 仓库设为 **Private** 或直接删除（注意历史提交里仍有旧 Key，所以必须重置 Key，不能只删文件）。
3. 接码平台之外的密钥也不要复用。

## 部署步骤（Windows 本机已有 wrangler）

在本目录（`sms-order-worker`）打开终端：

### 1. 登录 Cloudflare

```bash
wrangler login
```

会弹出浏览器让你授权自己的 Cloudflare 账号。本机之前登录态已过期，需要重新登录一次。

### 2. 创建 KV 命名空间

```bash
wrangler kv namespace create ORDERS
```

终端会输出类似：

```
[[kv_namespaces]]
binding = "ORDERS"
id = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

把 `id` 复制出来，替换 `wrangler.toml` 里 `00000000000000000000000000000000` 这串占位符，保存。

### 3. 设置密钥（不会出现在代码和仓库中）

```bash
wrangler secret put API_KEY
# 粘贴你【重置后】的新 API Key，回车

wrangler secret put ADMIN_PASSWORD
# 输入你新的管理员密码，回车
```

### 4. 部署

```bash
wrangler deploy
```

成功后终端会输出访问地址，一般形如：

```
https://endless-sms-orders.<你的子域名>.workers.dev
```

- 管理后台：`https://endless-sms-orders.<你的子域名>.workers.dev/admin`
- 买家链接：`.../o/<订单ID>`，后台生成的链接会自动使用当前访问域名，无需配置 `PUBLIC_BASE_URL`

### 5. 验证

- 打开 `/admin`，用你设置的 `ADMIN_PASSWORD` 登录
- 搜索项目 → 生成订单链接 → 手机打开链接 → 获取手机号 → 等验证码

## 本地调试（不花真实余额）

`.dev.vars` 已配置 `API_KEY=test-key` 用于本地模拟测试；真实调试时把它换成你的新 Key 即可。

```bash
wrangler dev
```

默认监听 `http://localhost:8787`。如果要连真实上游，确认 `.dev.vars` 里是真实 Key 或者用：

```bash
wrangler dev --var API_BASE:https://www.sms-endless.com
```

## 常见问题

**Q：直接把这个 GitHub 仓库连到 Cloudflare Pages 行不行？**
不行。Pages 只托管静态文件，`/api/*` 全部 404；必须用本目录的 Worker 版本。

**Q：部署后生成的链接是什么？**
`https://你的workers.dev域名/o/订单ID`，买家用手机直接能打开。想绑自己的域名，在 Cloudflare 后台 Workers → 你的 Worker → Settings → Domains & Routes 里添加 Custom Domain 即可。

**Q：修改了密钥 / 密码怎么生效？**
重新执行 `wrangler secret put API_KEY`（或 `ADMIN_PASSWORD`），不需要重新部署即可生效；改 `wrangler.toml` 里的变量则需要 `wrangler deploy`。

**Q：订单数据存哪？**
存在你账号下的 KV 命名空间 ORDERS 里，key 形如 `order:<订单ID>`，永久保存，除非你在后台删除订单。
