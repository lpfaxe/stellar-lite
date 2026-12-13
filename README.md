# Stellar Lite

> 模型（dsv4.1 / OpenAI 兼容）+ 角色卡 + 记忆库 + 工具表 + 安全边界，单进程轻量架构。

## 核心特点
- **四件套上下文**：每次请求固定以「角色卡 + 安全边界 + 静态工具表」作为系统前缀（最大化 KV-Cache 命中），动态层仅注入轻量记忆索引与当次触发事件，细节按需调用工具。
- **彻底解耦**：脱离 DSH 宿主与 `19k` 行单体 `bridge.js`；QQ 与 B站统一运行在同一个无 shell 沙箱大脑下。
- **保留全部能力与二代仿真**：QQ 二代仿真、SQLite 记忆库、B站全功能无 shell 工具、QQ 空间、记事本、文件柜、媒体/PDF/搜索/绘图及可选鱼缸小镇全部保留。
- **统一控制台（默认端口 3400）**：零构建深浅双色专业界面，集成四件套上下文实时预览、角色卡/安全边界编辑、模型测试沙箱、通道与记忆管理。

## 快速开始
```bash
# 安装可选依赖（PDF 解析、YAML 解析与 SVG->PNG 绘图渲染；若省略则会尝试回退到 STELLAR_SOURCE_REPO）
npm install

# 仅启动控制台（安全无副作用）
npm run console

# 从现有 Stellar 只读导入角色卡、记忆库与基础信息副本
npm run import:stellar

# 运行全套离线验收测试
npm test

# 交由 Windows 系统守护进程启动 / 重启（推荐，不占终端/AI 会话）
npm run service:start
npm run service:restart
```

## 文档
- **变更日志**：[CHANGELOG.md](CHANGELOG.md)
- **本版发布说明**：[docs/RELEASE-0.2.0.md](docs/RELEASE-0.2.0.md)
- **远程/服务器维护**：[docs/guides/REMOTE-MAINTENANCE.md](docs/guides/REMOTE-MAINTENANCE.md)
