# Endless 接码订单网页（管理员创建链接，买家自助接码）

一个不依赖任何 npm 包的 Node.js 小服务：

- **管理员后台** `/admin`：搜索项目、选择次数/有效期/运营商/地区，生成买家接码链接，查看已创建订单（复制链接、停用、启用、删除）。
- **买家接码页** `/o/<订单ID>`：手机端优先，点击获取手机号 → 自动轮询短信验证码 → 显示/复制验证码，支持释放号码、拉黑号码、再获取一个。
- **安全**：上游 API Key 只存在服务端 `config.json`，买家页面和任何接口都不会返回它。
- **数据**：订单保存在 `data/orders.json`（自动创建），重启不丢失。

## 一、配置

编辑 `config.json`：

```json
{
  "port": 3000,
  "apiBase": "https://www.sms-endless.com",
  "apiKey": "你的 Upstream API Key",
  "adminPassword": "admin123",
  "publicBaseUrl": ""
}
```

| 字段 | 说明 |
|------|------|
| `port` | 本地监听端口，默认 3000 |
| `apiBase` | 上游接码平台地址，默认 `https://www.sms-endless.com` |
| `apiKey` | 你的上游 API 密钥（已填写） |
| `adminPassword` | 管理员后台登录密码，**上线前务必修改** |
| `publicBaseUrl` | 买家可访问的公网地址，例如 `https://sms.example.com`。留空则按请求的 Host 自动生成；若用内网穿透/域名访问，建议填上，生成的链接才正确 |

也支持环境变量覆盖：`PORT`、`API_KEY`、`ADMIN_PASSWORD`、`PUBLIC_BASE_URL`、`API_BASE`。

## 二、启动

Windows 双击 `start.bat`，或在本目录执行：

```bash
node server.js
```

启动后：

- 管理后台：http://localhost:3000/admin
- 健康检查：http://localhost:3000/api/health

## 三、怎么给买家使用

1. 本地或服务器启动服务。
2. 浏览器打开 `/admin`，输入 `adminPassword` 登录。
3. 搜索项目（如“微信”），点击选中；设置可用次数、有效期、可选运营商/地区/备注，点击 **生成订单链接**。
4. 复制链接发给买家。买家打开后点“获取手机号”，把号码填到需要注册的平台；页面每 3 秒自动查询验证码，收到后显示并支持一键复制。
5. 买家可点“释放号码”（取号 10 秒后才能释放，这是上游规则）或“拉黑号码”（不可恢复）。收到验证码后上游会自动释放号码。

> 买家手机要能打开链接，`localhost` 链接只能在你自己电脑上打开。  
> 让外网访问的常见做法：
> - **Cloudflare Tunnel**（免费，无需公网 IP）：`cloudflared tunnel --url http://localhost:3000`，把拿到的 `https://xxxx.trycloudflare.com` 填到 `config.json` 的 `publicBaseUrl` 后重启；或者直接用这个域名访问 `/admin`。
> - **ngrok**：`ngrok http 3000`，同理。
> - 部署到有公网 IP 的服务器 / 云主机，开放对应端口，`publicBaseUrl` 填服务器地址。

## 四、业务规则（均按上游接口实现）

| 功能 | 服务端转发到上游 |
|------|------------------|
| 搜索项目 | `GET /api/v1/project` |
| 获取手机号 | `GET /api/v1/phone/search`（`projectCode`、`count=1`，可选 `operator`/`origin`） |
| 查询验证码 | `POST /api/v1/phone/code`，body `{ Numbers: [手机号], projectCode }` |
| 释放号码 | `POST /api/v1/phone/release`，body `{ numbers: [手机号], projectCode }` |
| 拉黑号码 | `POST /api/v1/phone/black`，body `{ numbers: [手机号], projectCode }` |

其他细节：

- 同一订单同时只能有一个“等待短信”的号码，避免重复占号；释放/拉黑/收到验证码后才能再取下一个。
- 买家每次取号消耗 1 次可用次数；次数用完或订单过期/停用后不能再取号。
- 验证码轮询为 3 秒一次；页面刷新后如果号码仍在等待，会自动恢复轮询。
- 上游返回的 `price` 会随号码显示给买家参考；实际扣费以上游为准。

## 五、目录结构

```
sms-order-web/
├─ server.js          # HTTP 服务：静态页面 + 管理接口 + 买家接口 + 上游代理
├─ config.json        # 密钥、端口、管理员密码等
├─ start.bat          # Windows 一键启动
├─ public/
│  ├─ admin.html      # 管理后台
│  ├─ admin.js
│  ├─ order.html      # 买家接码页
│  ├─ order.js
│  └─ style.css       # 共用样式
├─ data/
│  └─ orders.json     # 订单数据（运行时自动生成）
└─ README.md
```

## 六、注意事项

- 请妥善保管 `config.json`，不要把它提交到公开仓库或发给别人；里面的 `apiKey` 可直接消费你的余额。
- 对外分享的只有 `/o/<订单ID>` 链接，链接中的 ID 随机生成、不可枚举出其他订单；如链接泄露，可在后台“停用”或“删除”。
- 买家取号会真实扣除你在上游平台的余额，请合理设置次数和有效期。
