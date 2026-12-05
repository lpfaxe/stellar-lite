# Stellar Lite

> 模型（OpenAI 兼容 / DeepSeek）+ 角色卡 + 记忆库 + 10 个静态网关工具 + 安全边界，单进程轻量架构。

## 核心特点

- **四件套上下文与 KV-Cache 稳定前缀**：每次推理固定以「角色卡 + 安全边界 + 静态工具表」作为系统前缀，动态层仅注入轻量记忆索引与当次触发事件，细节按需调用工具。
- **10 个静态网关工具**：`tool_help` · `qq` · `bili` · `qzone` · `memory` · `notepad` · `media` · `web` · `town` · `rss`。
- **SQLite Schema v7 记忆模块**：支持话题切分、摘要页、长期事实（含隐私分级过滤）、情景日志与做梦回调（`node:sqlite` 内置驱动，无须外部数据库）。
- **QQ 二代仿真与互呛止损**：支持 OneBot v11 HTTP/WS（含 `targetUin` 多号隔离与主人白名单）、媒体/连发防抖、通讯录一键同步与 `ChatGuard` 会话级限速。
- **零构建统一控制台（默认 `127.0.0.1:3400`）**：深浅双色管理界面，集成总览、大脑/工具直调与人物切换、QQ/B站/QZone/媒体操作、记忆工作台、原始配置与快照灾备、安全会话吊销。
- **可调思考强度**：控制台可在 `none` / `low` / `medium` / `high` / `max` 间热切换（DeepSeek 下 `medium` 会映射为 `high`）。
- **Windows 原生进程托管**：提供 `service-ctl.mjs` 与 `keepalive-watchdog.mjs`，支持优雅重启（exit code 75）、崩溃退避及 Windows 开机自启。

## 环境要求

- **Node.js `>= 22.13.0`**（利用内置 `node:sqlite` 与原生 `fetch`，核心运行零必选外部依赖）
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
| `core/` | 大脑循环（`brain/`）、SQLite 记忆模块（`memory/`）、安全边界（`security/`）、二代仿真与限速（`social-v2/`） |
| `tools/` | 10 个静态网关工具及对应适配器（`qq/`、`bili/`、`qzone/`、`memory/`、`media/` 等） |
| `triggers/` | 入站事件与定时调度（`qq-ws.js`、`scheduler.js`、`event-bus.js`、`outbox.js`） |
| `console/` | 独立控制台 HTTP 服务、鉴权、`/api/*` 路由与零构建前端页面 |
| `scripts/` | 离线测试套件（`test-all.mjs`）、系统进程托管（`service-ctl.mjs`、`keepalive-watchdog.mjs`）与导入脚本 |
| `config.example.json` | 脱敏配置模板 |

## 安全与隐私提示

- 所有运行时配置（含 API Key、OneBot Token、B 站凭据）、控制台口令与 SQLite 记忆库均保存在 `data/` 目录下，已在 `.gitignore` 中忽略，**切勿提交到公开仓库**。
- 控制台默认仅监听 `127.0.0.1:3400`，远程访问需显式配置来源与一次性口令。

## 许可证

[MIT](LICENSE)
