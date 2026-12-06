# Changelog

All notable changes to **Stellar Lite** will be documented in this file.

## [未发布]

### Added
- **全渠道统一收件箱（`core/inbox`）与控制台收件箱页**：统一汇集 QQ、B 站评论、QQ 空间互动与鱼缸小镇消息，内置幂等去重与同帖点赞聚合、10 分钟隐私隔离快照、防注入批处理与夜间归档入记忆池。
- **鱼缸小镇桥接与真实接口调用**：支持小镇回合长轮询作答（`AgentLoop` 不挂外发工具防串台）、真实读写分派与花钱动作二次确认、以及缺省/别名/非法 `topic` 可行动提示。
- **256MB 图片夹与文件管理**：新增 `core/media/image-store.js`、控制台图片夹页面与配额/魔数校验。
- **手机端原生化适配与控制台视觉重构**：基于 [`heydamir/unslop`](https://github.com/heydamir/unslop)（Damir Sokolovsky, CC BY 4.0）设计准则与中文排版规范重构登录页与主控制台，新增手机端 5 格安全区底栏、上滑抽屉全菜单、2×2 KPI 卡片、单行横滑状态条与 `HTTPS Secure` Cookie 支持。

### Security & Fixes
- **全栈安全加固**：收紧 `FILE_READ_DENY_RE` 与祖先符号链接真实路径校验、修复 `memory` 工具 `read_topic` 嵌套权限判定漏洞并强化非主人隔离、限制 `town.bridge.pluginLib` 不可指向 `dataDir`、`bili` 字幕改走 `safeFetch`、补全嵌套配置密钥与日志 Cookie 脱敏、限制 `snowluma.webuiUrl` 仅允许本机回环、加固控制台 `timingSafeEqual` 与畸形请求处理。
- **WS 断线自愈与稳定性修复**：修复 `triggers/qq-ws.js` 重连定时器未及时置空导致看门狗 `_ensureConnected()` 被跳过的问题；修复 `ChatGuard.status()` 时间基准注入测试问题。

## [0.2.0] - 2026-12-05

### Added
- **控制台思考强度（`reasoningEffort`）热切换**：`LlmClient` 支持 `none` / `low` / `medium` / `high` / `max` 归一化与透传，控制台概览页与大脑页可即时切换；`askDream` 兼容 `{ system, user, maxTokens, reasoningEffort }` 对象入参。
- **模型调用有限重试与失败可见**：对 429 / 5xx / 超时 / 网络异常重试 2 次（尊重 `Retry-After`，上限 5s），失败写入 `data/state/last-turn-failure.json`，`/api/status`、控制台顶栏与概览页展示，QQ 会话自动追加一条 Outbox 兜底提示。
- **回合分段落盘**：`AgentLoop` 在入口与每轮工具调用后增量持久化，异常中断不再丢失整轮对话。
- **WS 心跳看门狗与观测字段**：每 30s 检查，90s 无心跳主动断开重连；新增 `qq.ws.close` / `qq.ws.error` / `qq.ws.stale` 日志与 `stale` / `reconnects` / `lastCloseReason` 状态。
- **运行健康字段与死信**：EventBus / Outbox / Scheduler 健康状态接入 `/api/status`，失败记入 `failures.jsonl`，超过重试上限的消息记入 `outbox-dead.jsonl`。

### Changed
- **权限收紧**：`allowAllWhenEmpty` 缺省改为 `false`；`trusted` 仅限主人私聊；`bili.dm` / `bili.share_to_qq` 与 `qq.contacts` 提升为 owner 权限。
- **预算账本按月轮转**：`token-usage-YYYY-MM.jsonl`（兼容读取旧账本），预算检查加 30s 缓存并在回合内每轮复查。
- **队列与调度稳健性**：EventBus 按会话有界 FIFO（默认 20，排空释放）、Outbox 超限保留最新 100 条、Scheduler 增加单飞锁且仅在成功后推进每日任务。
- **控制台与依赖**：IP 前缀改为边界匹配、静态文件流补齐错误处理；可选依赖增加本地安装指引与启动自检。

### Fixed
- B 站游客 WBI/Cookie 链路、`bili focus` 参数契约、绘图渲染与抖音文本入参等回归问题。

## [0.1.0] - 2026-12-05

### Added
- **单进程轻量大脑与四件套上下文**：实现固定系统前缀（角色卡 + 安全边界 + 10 个静态网关工具表）与动态记忆/事件注入，`AgentLoop` 支持历史工具输出折叠与多模态直喂。
- **10 个静态网关工具**：统一收口为 `tool_help`、`qq`、`bili`、`qzone`、`memory`、`notepad`、`media`（含文档提取与纯 JS 二维码）、`web`、`town`、`rss`。
- **SQLite Schema v7 记忆模块**：支持话题切分、摘要页、长期事实与隐私分级、情景日志与遗忘等级、用户侧写与做梦整理任务。
- **QQ 通道增强与 `ChatGuard`**：支持 `targetUin` 多账号隔离、`allowAllWhenEmpty` 白名单控制、通讯录一键同步与 `qq.chatGuard` AI 账号互呛止损。
- **高权限零构建控制台（`127.0.0.1:3400`）**：支持总览、人物在线切换与工具直调、通道策略与手动操作、记忆工作台 CRUD、原始配置编辑、快照灾备恢复与会话吊销。
- **Windows 原生进程托管**：提供 `keepalive-watchdog.mjs`、`service-ctl.mjs`、`start-service.vbs` 与开机自启管理，支持时间戳校验的 `stop-service.flag` 安全重启与崩溃退避。
