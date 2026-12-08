# 🌌 星辰AI云电脑 · 会话保活控制台
## first 项目技术参考https://github.com/muyicn/ctyun-dashboard 

面向 **星辰AI云电脑（TeleAI / TeleAgent）** 的**多账号会话保活 + 一键连桌面**自建控制台。

单进程 Node 服务，零数据库，一条命令起一个只服务「星辰AI云电脑」的私有控制台：官方实例接口续期、休眠自动唤醒、真实运行态换取桌面链接、多用户配额隔离、深色实时日志面板。

![控制台首页](docs/screenshots/dashboard.png)

> 本项目只对接星辰AI云电脑（`agent.teleai.com.cn`），不包含任何其他云电脑平台。所有状态均来自官方接口，**不会伪造在线状态、不会返回假连接链接**。

---

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 🔁 会话保活 | 每周期调用官方 `instance/refresh`（续期）+ `instance/heartbeat`（心跳），维持会话不过期；单次失败自动进入下一轮，不拖垮整批 |
| 😴 休眠自动唤醒 | 检测到实例休眠（`status=3 / statusReason=10`）自动下发 `start`，轮询等待进入运行态（`status=4` 或 `100`） |
| 🖥️ 一键连桌面 | **仅在实例确实运行时**才向官方换取一次性连接票据并打开 `pc.ctyun.cn`，唤不醒时如实报错 |
| 📊 实时控制台日志 | SSE 推流、级别色条、来源标签、同类例行日志折叠 `×N`、按类别/关键字过滤、暂停滚动、导出、清屏 |
| 👥 多用户与配额 | 超级管理员可为每个成员设置「最多可添加几台云电脑」，也可直接在后台添加成员（无需开放注册） |
| 🎭 个性化头像 | 内置 Emoji 预设、内置头像库、本地上传（自动裁成 256×256）、图片链接导入 |
| 🔐 令牌加密落盘 | 会话令牌以 AES-256-GCM 密文存储在 `data/app_config.json`，接口只回 `hasToken` |
| 📦 备份与还原 | 账号配置可一键导出/导入 JSON |

## 界面预览

**控制台日志面板**：深色终端风格，来源彩色标签 + 折叠计数 + 四类过滤。

![日志面板](docs/screenshots/log-panel.png)

**用户与配额管理**：改配额、改密码、删除成员，以及超级管理员直接添加成员。

![用户与配额管理](docs/screenshots/admin-users.png)

**个性化头像**：Emoji / 头像库 / 上传 / 链接四种方式。

![个性化头像](docs/screenshots/avatar-settings.png)

**添加云电脑**：粘贴 `x-token` 校验后入库。

![添加云电脑](docs/screenshots/add-account.png)

## 快速开始

环境要求：**Node.js 18+**（推荐 20/22），无需 Python、无需数据库。

```bash
git clone https://github.com/Shuying-exquisite/teleai-ctyun-dashboard.git
cd teleai-ctyun-dashboard
npm install --omit=dev
node server.js
```

Windows 也可以直接双击 `start_dashboard.bat`。

打开 <http://127.0.0.1:8571>：

- 首次启动自动创建管理员账号 **`admin` / `admin123`**，登录后请立刻在「修改密码」里改掉
- 数据目录 `data/` 存放配置、加密主密钥、日志与会话，**已被 `.gitignore` 排除**，请勿提交

## Docker 部署（推荐用于服务器）

```bash
git clone https://github.com/Shuying-exquisite/teleai-ctyun-dashboard.git
cd teleai-ctyun-dashboard
docker compose up -d --build
```

- 镜像基于 `node:20-alpine`，构建完约 140 MB
- 端口 `8571` 直接映射到宿主机，容器内自带 `/api/status` 健康检查
- `./data` 挂载到容器 `/app/data`，重建容器不丢配置、令牌和日志
- `restart: always`，服务器重启后自动拉起
- 查看日志：`docker logs -f teleai-dashboard`
- 更新版本：`git pull && docker compose up -d --build`

> 面板默认监听 `http://<服务器IP>:8571`，请务必在云厂商安全组放行该端口，并**第一时间改掉默认的 admin 密码**。

## 添加云电脑账号

1. 浏览器登录 <https://agent.teleai.com.cn/teleagent>
2. 打开开发者工具，从请求头复制会话令牌 `x-token`（形如 `Ab3xK9:eyJhbGciOi...` 的「租户码:JWT」）
3. 控制台点「➕ 添加云电脑」→ 选择「🌌 星辰AI云电脑」→ 粘贴令牌 →「校验令牌」→ 保存

> 官方接口除 `x-token` 外还需要 `x-timestamp`（秒级）、`x-nonce`、`x-superagent-device-id`。控制台会自动补齐这些安全头，无需手工构造。

## 多用户与配额

- 管理员在「⚙️ 系统管理 → 👥 用户与配额管理」查看所有成员、调整每人可添加的云电脑数量上限
- 同页可直接「添加成员」：填用户名、初始密码、配额即可，创建后把初始密码告知对方
- 每个成员只看到自己名下的云电脑，配额用满后无法继续添加
- 成员忘记密码，管理员可在同一页面直接重置

## 常用接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 登录，返回 `token` |
| GET | `/api/accounts` | 账号列表（含 `features.keepAlive`、`stats.keepAliveStatus`、`liveMetrics`） |
| POST | `/api/accounts/teleai/verify-token` | 校验星辰令牌 |
| POST | `/api/accounts/teleai/add` | 新增星辰账号 |
| POST | `/api/accounts/:id/teleai/pulse` | 手动触发一次 refresh + heartbeat |
| POST | `/api/accounts/:id/teleai/connect` | 换取连接票据并打开桌面（支持 `wait:false` 非阻塞） |
| GET | `/api/accounts/:id/teleai/instance-status` | 查询实例运行态快照 |
| GET | `/api/admin/users` | 管理员：用户列表 |
| POST | `/api/admin/users` | 管理员：添加成员 |
| GET | `/api/logs/stream` | SSE 实时日志流 |

## 目录结构

```
server.js                     主服务（HTTP 路由 + WebSocket + SSE 日志）
app/auth_manager.js           用户、会话、配额
app/persist_log.js            日志落盘、例行日志折叠、历史回灌
app/teleai/teleai_client.js   星辰客户端：安全头、实例 API、保活、开桌面
app/tasks/scheduler.js        星辰专用保活看护调度器
app/static/                   前端（index.html / app.js / style.css / avatars）
tests/                        语法闸门 + 星辰客户端 + 卡片渲染测试
tools/                        无头浏览器自检与截图脚本
docs/screenshots/             README 截图
data/                         运行时数据（配置、密钥、日志、会话；不入库）
```

## 测试与自检

```bash
npm run check        # 语法闸门（server / 日志 / 调度 / 星辰客户端 / 前端）
npm run test:teleai  # 星辰客户端 + 卡片渲染
npm test             # 全部
```

`tools/` 下的脚本用 Edge 无头模式跑真实页面，用于界面回归与截图，例如：

```bash
node tools/check_log_ui_anon.js     # 日志面板分类/搜索/暂停/计数
node tools/check_avatar_ui.js       # 头像渲染、注入防护、上传/链接
node tools/check_admin_pwd_layer.js # 弹窗层级（弹窗套弹窗不被遮挡）
```

## 配置说明

| 位置 | 内容 |
| --- | --- |
| `data/app_config.json` | 系统设置、用户、账号（令牌为密文） |
| `data/.master.key` | AES-256-GCM 主密钥，删除后已存令牌无法解密 |
| `data/*.log` | 控制台日志 |
| `data/auth_sessions.json` | 登录会话 |

保活周期建议 **300 秒**，且不要超过实例的 `connectTimeout`（默认 600 秒）。

## 已知限制

- 桌面连接票据是**一次性**的，重复使用会返回 `58100 使用的token失效`，控制台每次点击都重新换取
- 令牌过期后需要重新从浏览器复制 `x-token`
- 仅操作你本人名下的实例，无法也不应代管他人账号

## 免责声明

本项目为个人自用的第三方工具，与星辰AI云电脑官方无任何关联。使用前请确认符合官方的服务条款；因使用本工具导致的账号异常、数据丢失或其他损失，作者不承担责任。请勿将本工具用于商业代管、账号租售等违规场景。

## 许可

[MIT](LICENSE)

实现思路参考并起源于 [muyicn/ctyun-dashboard](https://github.com/muyicn/ctyun-dashboard)，当前版本已重写为只对接星辰AI云电脑的单平台架构。
