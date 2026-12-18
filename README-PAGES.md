# 接码订单网页 — Cloudflare Pages（连接 GitHub 仓库）版

## 一、这个版本和之前有什么不同

你之前把 `sms-order-web` 推到 GitHub，再用 Cloudflare Pages 连接仓库部署，这样是不行的：

- Cloudflare Pages 只会托管静态文件，`server.js` 不会被运行，`/api/*` 全部 404；
- 订单原本存在本机 `data/orders.json`，云端没有这个文件。

所以这个版本改成 Pages 原生支持的 **Pages Functions + KV** 结构，由 Pages 在边缘运行后端代码，页面文件照旧静态托管：

```
仓库根目录/
├── functions/
│   └── api/
│       └── [[path]].js     ← 后端：接管 /api/*（替代 server.js）
├── public/
│   ├── admin.html / admin.js
│   ├── order.html / order.js
│   ├── style.css
│   └── _redirects          ← 页面路由：/ → /admin，/o/<订单号> → 买家页
└── .gitignore
```

不需要构建命令，不需要 `npm install`，不需要 `node_modules`。

## 二、把文件推上 GitHub

**仓库根目录必须直接看到 `functions/` 和 `public/` 这两个文件夹**（不要再多套一层 `sms-order-pages/`）。

1. 删掉仓库里旧版本的 `server.js`、`config.json`、`data/`、`README.md`、`start.bat`，以及旧的 `public/` 整个文件夹。
   - 旧的 `config.json` 虽然 API 密钥已清空，但 `adminPassword` 还在里面，别留着。
2. 把本文件夹 `sms-order-pages/` 里的全部内容放到仓库根目录，提交并推送。
   - `.dev.vars` 是本地测试用的，已被 `.gitignore` 忽略，不要提交。
3. **同时请确认已到 sms-endless 后台重置过 API 密钥**。旧密钥已经在 GitHub 公开历史里泄露，删文件不会清除历史记录。

## 三、Cloudflare Pages 控制台配置

进入你的 Pages 项目（Workers & Pages → 你的项目）：

### 1. 建一个 KV 命名空间（存订单用）

左侧菜单 **Storage & Databases → KV → Create a namespace**，名字随意，例如 `endless-orders`。

### 2. 构建配置

**Settings → Builds & deployments**：

| 配置项 | 值 |
|---|---|
| Framework preset | None |
| Build command | 留空 |
| Build output directory | `public` |
| Root directory | 仓库根目录（留空 / `/`） |

> 关键：输出目录必须是 `public`，并且 `functions/` 在输出目录的上一级（即仓库根目录）。Pages 会在构建时自动发现 `functions/` 并部署成 Functions。
>
> 如果你不想把文件放在仓库根目录，也可以放在某个子文件夹（例如 `sms-order-pages/`），那就在 Pages 里把 **Root directory** 设成这个子文件夹，Build output directory 仍填 `public`。

### 3. 绑定 KV

**Settings → Bindings → Add → KV namespace**（部分界面在 Settings → Functions → KV namespace bindings）：

- Variable name：`ORDERS`（必须一字不差）
- KV namespace：选刚才建的 `endless-orders`

### 4. 设置环境变量 / Secret

**Settings → Variables and Secrets → Add**：

| 变量名 | 值 | 类型 |
|---|---|---|
| `API_KEY` | **重置后的** sms-endless API 密钥 | Secret（加密） |
| `ADMIN_PASSWORD` | 你自己设的后台密码 | Secret（加密） |
| `API_BASE` | 可不填，默认 `https://www.sms-endless.com` | Text |
| `PUBLIC_BASE_URL` | 可不填，默认自动用当前访问域名 | Text |

> 也可以把 `PUBLIC_BASE_URL` 填成你的正式地址（如 `https://你的项目.pages.dev`），这样后台生成的订单链接会统一用这个域名。

### 5. 重新部署一次（必做）

绑定和环境变量改动**只对新部署生效**。到 **Deployments** 页面，对最新一次部署点 **Retry deployment（重试部署）**，或者往仓库再推一个 commit。

## 四、验证是否成功

部署完成后，打开 `https://<你的项目>.pages.dev`：

1. `/` 会自动跳到 `/admin`，看到管理员登录页 → 说明静态路由正常。
2. 输入 `ADMIN_PASSWORD` 登录，搜索项目能出结果 → 说明 `API_KEY` 生效。
3. 选项目 → 生成订单链接，得到 `https://<你的项目>.pages.dev/o/xxxxxxxx`。
4. 手机打开这个链接 → 能显示项目名 → 点“获取手机号”→ 显示号码并每 3 秒轮询验证码 → 收到后显示验证码。完整跑一遍就说明 KV 和上游接口都通了。

也可以直接在浏览器打开 `https://<你的项目>.pages.dev/api/health`，返回 `{"ok":true,...}` 说明 Functions 已部署。

## 五、常见问题

| 现象 | 原因 / 解决 |
|---|---|
| `/api/health` 返回 404 或一段 HTML | `functions/` 没被识别：确认仓库根目录结构是 `functions/api/[[path]].js`，且 Build output directory = `public`；改完要重新部署 |
| 接口返回“服务端未配置 API_KEY” | `API_KEY` 没加或加完没重新部署 |
| 接口 500，终端日志提示 `env.ORDERS` 为空 / KV 报错 | 绑定变量名必须是 `ORDERS`，且加完要重新部署 |
| 登录一直提示密码错误 | 没设 `ADMIN_PASSWORD` 时默认是 `admin123`；设了之后没重新部署仍会用旧的 |
| `/admin` 能开，`/o/<id>` 404 | 确认 `public/_redirects` 已提交，且内容是 `/o/*  /order  200` |
| 买家用 `localhost` 链接打不开 | 后台生成的链接用当前访问域名，请用 `*.pages.dev` 域名打开后台再复制链接，或配置 `PUBLIC_BASE_URL` |
| 免费额度 | Pages Functions 每天 10 万次请求；KV 每天 10 万次读、1000 次写。正常个人使用足够，注意不要把订单次数设得太大导致频繁取号 |

## 六、本地开发（可选）

本机已装 wrangler，可在 `sms-order-pages/` 目录下测试，不会动真实余额（配合本地模拟上游）：

```bash
wrangler pages dev public --kv ORDERS --port 8788
```

`.dev.vars` 里放 `API_KEY` / `ADMIN_PASSWORD`（已被 git 忽略）。正式部署仍然走 GitHub + Pages 控制台。
