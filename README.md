# Stellar Lite（可选分支：`feat/server-deploy`）

> 本分支在 [`main`](../../tree/main) 纯本地轻量内核的基础上，额外包含**云服务器部署、SSH 反向隧道、远程夜间维护协同与 Tailscale 私网远程控制台**支持；如果只需要纯本地单机运行，请切回 [`main`](../../tree/main) 分支（零必选外部依赖）。

## 本分支新增能力与使用入口

- **安装传输依赖**：本分支通过纯 Node `ssh2` 连接服务器（无需本机安装 OpenSSH 客户端），请先执行 `npm install`。
- **云端 Ubuntu `systemd` 部署**：见 [`deploy/MIGRATE.md`](deploy/MIGRATE.md) 与 [`deploy/README.md`](deploy/README.md)（含 `ubuntu-setup.sh`、`stellar-lite.service`、`patch-config.mjs` 及 **Tailscale 私网远程访问** 指引）。
- **家机 SSH 反向隧道**：`npm run tunnel -- --host <YOUR_SERVER_IP>` 或 `node scripts/tunnel-keepalive.mjs`（内置 `data/state/ssh/known_hosts.json` SHA-256 TOFU 主机指纹校验，防止中间人攻击）。
- **夜间远端记忆维护交接**：见 [`docs/guides/REMOTE-MAINTENANCE.md`](docs/guides/REMOTE-MAINTENANCE.md) 与 `npm run test:maint`。

---

> 模型（OpenAI 兼容 / DeepSeek）+ 角色卡 + 记忆库 + 10 个静态网关工具 + 安全边界，单进程轻量架构。

## 核心特点

- **四件套上下文与 KV-Cache 稳定前缀**：每次推理固定以「角色卡 + 安全边界 + 静态工具表」作为系统前缀，动态层仅注入轻量记忆索引、10 分钟跨端快照与当次触发事件，细节按需调用工具。
- **10 个静态网关工具**：`tool_help` · `qq` · `bili` · `qzone` · `memory` · `notepad` · `media` · `web` · `town` · `rss`。
- **全渠道统一收件箱（`core/inbox`）**：汇集 QQ、B 站评论、QQ 空间互动与鱼缸小镇事件，支持幂等去重、点赞聚合、10 分钟隐私隔离快照、防注入批处理与夜间记忆池归档。
- **鱼缸小镇与 256MB 图片夹**：支持鱼缸小镇回合桥接与真实接口调用，以及带配额控制和文件魔数校验的独立图片管理。
- **SQLite Schema v7 记忆模块**：支持话题切分、摘要页、长期事实（含隐私分级过滤）、情景日志与做梦回调（`node:sqlite` 内置驱动，无须外部数据库）。
- **QQ 二代仿真与互呛止损**：支持 OneBot v11 HTTP/WS（含 `targetUin` 多号隔离与主人白名单）、媒体/连发防抖、通讯录一键同步与 `ChatGuard` 会话级限速、WS 心跳看门狗自愈。
- **零构建桌面 + 手机端控制台（默认 `127.0.0.1:3400`）**：界面参考 [`heydamir/unslop`](https://github.com/heydamir/unslop)（Damir Sokolovsky, CC BY 4.0）设计准则与中文排版规范重构，提供深浅双主题、桌面分组侧边栏、手机端 5 格安全区底栏与上滑全菜单抽屉，集成总览、收件箱、大脑/工具直调、通道、小镇、图片夹、记忆、备份与访问控制。
- **全栈安全隔离**：严格限制敏感凭据读取与祖先符号链接穿透、非主人记忆话题越权隔离、B 站字幕 SSRF 防护、嵌套配置密钥脱敏以及反代 `HTTPS Secure` Cookie 支持。
- **Windows 原生进程托管**：提供 `service-ctl.mjs` 与 `keepalive-watchdog.mjs`，支持优雅重启（exit code 75）、崩溃退避及 Windows 开机自启。

## 可选分支：云服务器部署与远程运维（`feat/server-deploy`）

`main` 分支保持纯本地单机极简运行（**零必选外部依赖**）。如果你需要将主程序部署到云端 Ubuntu 服务器（如本地保留 QQ / OneBot，云上常驻大脑与夜间维护），可切换到可选分支 [`feat/server-deploy`](../../tree/feat/server-deploy)：

```bash
git checkout feat/server-deploy
npm install   # 安装可选分支所需的 ssh2 传输依赖
```

`feat/server-deploy` 分支额外提供：
- **Ubuntu `systemd` 云端部署资产**（`deploy/`：`ubuntu-setup.sh`、`stellar-lite.service`、`patch-config.mjs` 等）
- **纯 Node SSH 反向隧道与守护**（`scripts/tunnel.mjs`、`scripts/tunnel-keepalive.mjs`，支持 SHA-256 主机指纹固定防 MITM）
- **云端夜间记忆维护协同**（`scripts/maint/`）与 **Tailscale 零公网暴露私网远程控制台配置指引**（`deploy/README.md`）

## 环境要求

- **Node.js `>= 22.13.0`**（利用内置 `node:sqlite` 与原生 `fetch`，`main` 分支核心运行零必选外部依赖）
- 可选依赖（按需安装）：`@resvg/resvg-js`、`js-yaml`、`pdfjs-dist`（用于 SVG 栅格化、YAML 解析与 PDF 文本提取）

## 快速开始

```bash
# 1. 复制示例配置并填写你的模型 API Key 与主人账号信息
cp config.example.json data/config.json

# 2. 仅启动控制台（安全无副作用，默认 http://127.0.0.1:3400）
npm run console

# 3. 运行全套离线验收测试
npm test

# 4. 启动完整服务（大脑 + 触发器 + 控制台）
npm start
```

Windows 下推荐通过系统守护进程托管（无需手动挂起终端）：

```bash
npm run service:start    # 后台拉起 watchdog + 服务
npm run service:status   # 查看进程、端口与自启状态
npm run service:restart  # 安全重启
npm run service:stop     # 停止托管进程
npm run service:install  # 安装 Windows 登录开机自启
```

若从旧版 Stellar 迁移已有角色卡与记忆库副本，可运行只读导入脚本：

```bash
npm run import:stellar
```

## 目录结构

| 目录 / 文件 | 说明 |
|---|---|
| `index.js` | 主入口：初始化应用、控制台服务与后台触发器 |
| `core/` | 大脑循环（`brain/`）、SQLite 记忆模块（`memory/`）、安全边界（`security/`）、统一收件箱（`inbox/`）、图片存储（`media/`）、鱼缸小镇桥接（`town/`）、二代仿真与限速（`social-v2/`） |
| `tools/` | 10 个静态网关工具及对应适配器（`qq/`、`bili/`、`qzone/`、`memory/`、`media/`、`town/`、`rss/` 等） |
| `triggers/` | 入站事件与定时调度（`qq-ws.js`、`scheduler.js`、`event-bus.js`、`outbox.js`） |
| `console/` | 独立控制台 HTTP 服务、鉴权、`/api/*` 路由与桌面/手机端零构建前端页面 |
| `scripts/` | 离线测试套件（`test-all.mjs`）、系统进程托管（`service-ctl.mjs`、`keepalive-watchdog.mjs`）与导入脚本 |
| `config.example.json` | 脱敏配置模板 |

## 安全与隐私提示

- 所有运行时配置（含 API Key、OneBot Token、B 站凭据）、控制台口令与 SQLite 记忆库均保存在 `data/` 目录下，已在 `.gitignore` 中忽略，**切勿提交到公开仓库**。
- 控制台默认仅监听 `127.0.0.1:3400`，公网或转发来源默认只读，需显式配置白名单与一次性口令。

## 许可证

[MIT](LICENSE)
