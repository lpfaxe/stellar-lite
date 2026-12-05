# Changelog

All notable changes to **Stellar Lite** will be documented in this file.

## [0.1.0] - 2026-12-05

### Added
- **单进程轻量大脑与四件套上下文**：实现固定系统前缀（角色卡 + 安全边界 + 10 个静态网关工具表）与动态记忆/事件注入，`AgentLoop` 支持历史工具输出折叠与多模态直喂。
- **10 个静态网关工具**：统一收口为 `tool_help`、`qq`、`bili`、`qzone`、`memory`、`notepad`、`media`（含文档提取与纯 JS 二维码）、`web`、`town`、`rss`。
- **SQLite Schema v7 记忆模块**：支持话题切分、摘要页、长期事实与隐私分级、情景日志与遗忘等级、用户侧写与做梦整理任务。
- **QQ 通道增强与 `ChatGuard`**：支持 `targetUin` 多账号隔离、`allowAllWhenEmpty` 白名单控制、通讯录一键同步与 `qq.chatGuard` AI 账号互呛止损。
- **高权限零构建控制台（`127.0.0.1:3400`）**：支持总览、人物在线切换与工具直调、通道策略与手动操作、记忆工作台 CRUD、原始配置编辑、快照灾备恢复与会话吊销。
- **Windows 原生进程托管**：提供 `keepalive-watchdog.mjs`、`service-ctl.mjs`、`start-service.vbs` 与开机自启管理，支持时间戳校验的 `stop-service.flag` 安全重启与崩溃退避。
