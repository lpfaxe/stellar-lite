# CHANGELOG.md — Stellar Lite 变更日志

> 格式约定：按时间倒序记录。每次代码/配置/人设/重要文档改动，必须同步更新 `[未发布]` 或对应版本条目、[`docs/HANDOFF.md`](docs/HANDOFF.md) 与 [`docs/changes/`](docs/changes/_TEMPLATE.md)。

---

## [0.3.0] - 2026-12-15

### 记忆系统 v2 与运行时可靠性
- 记忆库 Schema v8：2-gram FTS5 中文检索、情景/事实/见闻双轨融合、紧凑记忆包、生命周期与纠错覆盖；寒暄和纯串联不复述无关记忆。
- 记忆信用以实际召回/使用为据；看图回写可作为后续检索线索；新增 `npm run eval:memory` 离线基准。
- 记忆写入/索引事务化，剪窗临时文件原子替换，维护互斥、失败计数与降级可观测；QQ 空间 AVIF 异步并发、B站风控重试、表单发布与参数校验补强。

### 预算与自主执行边界
- 主人本人私聊与控制台直接对话照常计费但不占每日硬限/分类限/单人限；群聊、非主人与后台任务仍受限。控制台分开显示「计入限额」与「主人聊天另记」。
- 新增 ExecutionGovernor：统一执行来源、剥离非主人来源的 force、按真实出口与目的地计次；QQ/空间/B站/小镇写与 Office 生成都有每日自主额度，敏感删除拒绝。
- 急停贯穿模型轮次、每次工具调用、QQ 发送、outbox 与定时器；错误不落入 outbox 绕道；失败退避、在途去重；独立状态与无正文审计。

### Secretary：真实 Office 产物、台账与总闸
- **Office 网关**（经 tool_use 按需，不占默认工具列）：Excel `comparison_matrix`（三表/筛选/统计）、Word `report`/`minutes`/`memo`、PowerPoint `briefing`/`review`/`status_update`，共 7 个真实格式模板。
- Word 支持标题/正文/要点/表格/图片/来源/页眉页脚页码；PPT 支持 16:9 固定版式/表格/图片/原生图表/备注/页码。可选依赖精确锁定 exceljs@4.4.0、docx@9.16.2、pptxgenjs@4.0.1，缺包或不兼容清楚报错且不影响核心。
- 受管产物目录：不可变版本、SHA-256、模板与回读校验元数据、鉴权下载；危险公式样文字纯文本化，禁宏/ActiveX/外部关系与危险嵌入；生成后 ZIP/OOXML 重开核对结构与内容（不代替真实 Office/WPS 视觉验收）。
- **QQ send_file**：只认已登记的受管产物 ID/版本且只发主人私聊，不接受任意路径/URL；仅真实 file_id 回执才确认，超时或缺回执转待核对、占额度且不自动重发。
- **工作台账**：主人明确委托建项并定义验收标准；草稿默认不自动跑，主人授权后才到期跟进。独立 SQLite、轮次/时限/费用/每日运行上限、预算前置、急停；模型只能提交完成候选，宿主逐件核验产物/回执及覆盖后才可完成，否则待主人验收。失败退避，进程重启不重放旧尝试；后台工作运行禁止对外发送写操作。
- **单一总闸与候选箱**：新 InitiativeCoordinator 默认关闭、单 timer/单在途，与旧 autonomy 互斥；统一到期工作与新鲜事筛选并共享模型次数/预算。公开 RSS/Atom 来源经规范化 URL/指纹去重/TTL/主题过滤，无候选不调模型；影子模式只进控制台候选箱（keep/dismiss/mute）。
- **受控朋友分享**：需显式开启总闸、退出试运行与启用 friend，且仅主人 kept 的候选可投递；固定模板只发主人本人私聊，带原文和“只看了标题/摘要、未读全文”的如实限定；朋友 ≤1/日、总自动主动 ≤2/日、免打扰/QQ 限次/急停、无回应弱降温。暂停与静音持久即时；超时/缺回执/回执写入失败进入 pending 不重发。
- **DSH 宿主接入 no-go**：本版不提供 DSH 网关或任意宿主执行。Windows 同用户隔离不足，须另行证明独立低权身份/容器或 VM、文件/凭据/网络边界与可杀进程树。

### 控制台与交付
- 新增「办公成果」「工作台账」「自主总闸与新鲜事」三页，桌面侧栏与移动导航可达，沿用控制台登录鉴权与主人写权限。
- 示例默认：work.enabled=false；coordinator.enabled=false、dryRun=true；coordinator.friend.enabled=false。开启前请按自身需求评估额度、来源和权限。
- 自动验证 112/112 passed；离线夹具与模拟通道覆盖记忆/预算/治理、三格式文档/安全回读、台账证据/恢复、候选筛选/朋友回执/静音/限次/控制台鉴权。真实 Office/WPS 视觉、真实模型/消息平台/RSS 与跨天长期运行未作为自动测试内容。
- 运行环境 Node.js ≥22.13；升级前备份 data；记忆 schema 自动迁移 v8，模板清单由 1 扩展到 7，旧 `comparison_matrix v1` 及已登记 Excel 产物保持兼容。
## [0.2.0] - 2026-12-14

### 鱼缸小镇控制台完整可视化界面（2026-12-13 21:56 已部署 ECS 并重启）
- **界面与入口**：`console/public/js/pages/town.js` 与 `style.css` 升级为 5 大模块可视化面板（概览与回合 / 足迹与串门对话气泡 / 社交与鲸遇动态 / 周边俯视地图与岛上玩法 / 相册、房间礼物、本周战绩与通知），「鱼缸小镇」从开发者面板移至日常导航（`console/public/index.html`、`app.js`），顶部状态栏与首页日常卡片增加快捷状态与直达入口；原 JSON 调试台折叠保留在开发者模式底部。
- **安全控制与后端代理**：`console/routes/town.js` 新增分组懒加载与缓存 `/api/town/section`（`look` 类 60s / 只读 25s 缓存，保护 30 次/小时限额）、图片安全代理 `/api/town/pic` 与 `/api/town/album-file`、不花钱的「自动答回合开关」`POST /api/town/bridge-toggle`（立即启停 `townBridge`）与免费「修改小镇名片」`POST /api/town/card`（含长度校验与出站脱敏防漏主人 QQ）；`core/town/api.js` 同步修正上游断连不再误报 `bad_topic`。
- **部署与验证**：经 `deploy-ecs.mjs` 上传 8 个文件，远端备份 `/root/stellar-lite-pre-20261213-215613-town-console-ui-code.tgz`（570K），远端 `node --check` 与 `test-all` **71/71 passed**，于 `21:56:28 CST` 重启 ECS `stellar-lite.service`（`active`、`NRestarts=0`）；经 `127.0.0.1:3401` 只读核验 `/api/status`、`/api/town/overview`、`/api/town/section?name=social`、`/api/town/section?name=map` 与 `/api/town/pic`（`200 image/jpeg nosniff 140663B`）全部通过。

### Cetus 接上鱼缸小镇（2026-12-13 21:25 已部署重启）
- **现象**：`town` 工具一直返回 `plugin_missing`（`logs/town-tool.jsonl` 从 12-06 到 12-12 全是这条），控制台「鱼缸小镇」页也用不了。
- **根因**：生产配置里 `town.enabled=true`、接入码和 base 都有，但 `town.bridge.pluginLib` 是空的，且 ECS 上根本没有插件 `town-client.js`——`core/town/api.js` 直接报「未配置 pluginLib」。
- **改动**：把本机 `~/.dsh/plugins/fishbowl-town/lib` 全量（38 文件）上传到 `/opt/stellar-lite/vendor/fishbowl-town/lib`；配置补 `town.bridge.pluginLib`，并把 `town.bridge.enabled` 打开（长轮询回答小镇回合）。
- **验证**：`town status` 返回 `state=ready, town_name=Cetus, fish_id=44c7e61147b8, piggy ¥8.91`；`town look topic=我的` 正常；`/api/town/overview` 显示 bridge `running=true connected=true`，**已经答完 1 个 agency 回合**（1719ms），跳过 1 个 jingyu 回合。
- **回滚**：`/root/config-pre-town-20261213-2130.json`（改 pluginLib 前）、`/root/config-pre-townbridge-20261213.json`（开 bridge 前）；删 `/opt/stellar-lite/vendor/fishbowl-town` 即可退回 `plugin_missing`。

### 修复跨会话时间感知偏差：15 分钟前刚聊过不再误判“一整天没动静”（2026-12-13 17:31 已部署 ECS 并重启）
- **根因**：`autonomy:free` 独立会话看不到 `owner:private` 里刚发生的对话；`SessionStore` 落盘的 `user` 历史消息没有时间戳；`SocialV2Store` 未维护 `lastIncomingAt`。
- **修复**：
  - `core/social-v2/store.js`：补齐 `lastIncomingAt` 字段并在入站消息时更新（不污染 `lastAiReplyAt`）。
  - `core/autonomy/engine.js`：新增 `buildRecentConversationsSummary()`，在 `_tickFree` 中注入 `【近期对话动态】`（显示北京时间相对时长如 `15 分钟前` 与最近一句摘要，不创建幽灵会话）。
  - `core/brain/agent-loop.js` & `core/brain/session-store.js`：持久化 `user` 消息记录固定 `at` 时间戳，模型回放时按固定北京时间前缀 `[MM-DD HH:mm] ` 展开并剥离非标准字段，保住 KV-Cache 前缀不变。
- **验证与部署**：新增 Test 69，本机与远端 `node scripts/test-all.mjs` 均 **70/70 passed**；17:31:30 CST ECS 重启（`active`, `NRestarts=0`），备份 `/root/stellar-lite-pre-20261213-173119-time-awareness-code.tgz`（568K），重启后 `/api/status` 与 `/api/brain/autonomy` 全 200。

### 修「看不到引用内容」：入站自己解析被引用的那句（2026-12-13 17:20 已部署重启）
- **现象**：Cetus 收到 QQ 的「回复/引用」消息时看不到被引用的原文，回起来答非所问。
- **根因**：QQ 的 `reply` 段只带 `data.id`；SnowLuma 把引用正文拼进消息段的开关（`elementsToOneBotSegments` 的 `includeReplyContent`，`index.mjs:23084`）只在合并转发路径（`:38944`）开过，普通消息事件不拼接 → Lite 只拿到一个 id。
- **修法**：入站时解析 `_resolveQuoted(key, id)`：先查本地社交库（自己发过/最近收到的消息都存了 messageId），查不到再调 SnowLuma `get_msg`；结果拼成 `[引用 谁：原文…]` 放在正文最前（上下文组装读 plain），并把 `replyToText/replyToSender` 存进社交库；同一 id 有缓存（上限 200），查不到只记 `qq.quote.unresolved` 日志、不挡收消息。
- **验证**：Test 62（本地命中 / get_msg 兜底 / 缓存只查一次 / 查不到返回 null）；本机与远端 `npm test` **69/69**；部署 17:20:36 重启（active）。

### 轻伪意识 v1 + 控制台演化时间线可视化（2026-12-13 16:41 已部署 ECS 并重启）
- **每日自然语言自我沉淀**：`core/mind/store.js` 新增 `reflection` 与最多 30 条 `reflectionHistory`（含 `moodTone`/`styleDrift`/`recentFocus`/`openThreads`/`wishes`/`deltaNote`）及 `saveReflection`/`rollbackReflection`；`core/mind/engine.js` 新增 `reflectDaily`（结合近 7 天话题、B站/空间见闻、私人笔记与主人分寸，每天仅 1 次沉淀）与 `parseReflectionJson`，并在有沉淀时用自然语言替代冰冷 `mood=0.00`/RPG 数值条；群聊严密屏蔽关注/念头/心愿/反刍，仅留心境与轻微口吻微调。
- **去菜单化空白时间 + 主动提功能许可**：`triggers/scheduler.js` 每日做梦后自动触发 `mind.reflectDaily`；`core/autonomy/engine.js` 的 `_tickFree` 去掉 6 条机械编号菜单，改为注入她自己的「未完小念头 + 最近笔记标题 + 轻度许可」；`data/characters/cetus/persona.md` 补齐「刷到好玩玩法可先记笔记、真想要时顺口跟主人提、绝不自行安装」许可。
- **控制台演化可视化与回滚**：`console/routes/brain.js` 新增 `POST /api/brain/mind/reflect`（立即沉淀）、`POST /api/brain/mind/rollback`（回滚指定快照或 `__reset__` 清空动态层），并让 `/api/brain/context` 透传 `mind`；`console/public/js/pages/mind.js` 新增「自然语言心智沉淀」主卡（含私聊/群聊注入预览对比）与「演化时间线 & 变化对比」（自动标出新增关注/心愿、淡出项与口吻偏移，支持一键回滚）。
- **部署与验证**：经 `deploy-ecs.mjs` 上传 9 代码 + `characters/cetus/persona.md` 数据文件，备份 `/root/stellar-lite-pre-20261213-164103-light-mind-v1-{code,data}.tgz`（558K/469K），远端 `test-all` **68/68 passed**，于 `16:41:15 CST` 重启（`active`、`NRestarts=0`）；重启后 `/api/status`、`/api/brain/mind`、`/api/brain/context` 全 200（`hasMindBlock=true`）。

### 心智接入自由活动/对话 + 自主写操作硬闸 + 统一部署与本地 Git 卫生收口（2026-12-13 16:25 已部署 ECS 并重启）
- **心智层打通**：`core/mind/engine.js` 的 `snapshotForPrompt` 支持 `includePrivate` 群聊隐私隔离并新增 `noteFreeTurn`；`core/autonomy/engine.js` 的自由活动 `_tickFree` 与 `core/brain/context-assembler.js` 的动态用户层接入心智状态（静态系统前缀不变，KV-Cache 不受影响，群聊自动屏蔽私人反刍/意图）；`core/app.js` 在有效自主活动后同步记录到 `mind`。
- **自主写防重与硬闸**：`tools/qzone/index.js` 新增 `qzone-autonomy-guard.json`（联合 `seen-pool`），`tools/bili/index.js` 扩展 `quota.json`，在 `autonomySelf` 模式下对同日重复点赞/评论/三连静默去重跳过，并对自主发说说（默认 2/日）、空间评论（5/日）、空间点赞（10/日）、B站评论（5/日）、B站动态（2/日）设程序级上限（主人指令不受限）。
- **细节与部署/仓库工程化**：`core/brain/agent-loop.js` 将 `qq.share_card` 与 `bili.share_to_qq` 纳入 `qqReplied` 判定，并在 `onTurnEnd` 中排除仅看帮助/目录或失败的空转调用；新增统一 ECS 部署脚本 `scripts/deploy-ecs.mjs`（含防传密、自动建全父目录、保留属主安装、管道退出码保持与校验），配置 `.gitignore` 并初始化本地 Git；清理归档工作区残留杂物与 10 个空目录。
- **部署与验证**：经 `deploy-ecs.mjs` 备份 `/root/stellar-lite-pre-20261213-162518-all-five-code.tgz`（548K），上传 11 文件，远端 `node --check` 与 `test-all` **66/66 passed**，于 `16:25:32 CST` 重启（`active`、`NRestarts=0`）；重启后 `/api/status`（`loggedIn=true, wsConnected=true, good=true`）、`/api/brain/autonomy`、`/api/brain/mind`、`/api/qzone/today`、`/api/bili/today` 全 200。

### 真机结论：B站卡片走 get_mini_app_ark（Vela 同款），不是 share 段（2026-12-12 22:56 已部署重启）
- **之前的误判**：用 SnowLuma 的 `share` 段（内部拼极简 structmsg，无 `ver`/token）→ QQ 判「发送者版本过低」。
- **Vela 的真实做法**（`src/mcp-snowluma-safe.js:2745-2840`）：`get_mini_app_ark(type:'bili', title/desc/pic_url/jump_url)` 拿服务端生成的 ARK，再以 `{type:'json', data:{data: cardJson}}` 发出，卡片后补一条可点链接。
- **改动**：`tools/qq/index.js` 的 `share_card` 支持 `share.miniApp`（调 `get_mini_app_ark` → json 段 → 可选补链接）；`tools/bili/index.js` 恢复默认发卡片（`card:false` 才只发文本），传 miniApp 参数；help/registry 同步。Test 61 覆盖 json 段与 `com.tencent.miniapp_01`。
- **生产探针**：`get_mini_app_ark` 返回 `app=com.tencent.miniapp_01`、`ver=1.0.0.19`、带 `token` 与 `view`。
- **部署**：22:56:33 重启（active）、远端 `test-all` **62/62**；备份 `/root/stellar-lite-pre-20261213-0150-miniapp-card.tgz`（251406B）。

### B站分享改默认纯文本、卡片改可选（2026-12-12 22:50 已部署重启）
- **实测结论**：上一轮修好令牌后卡片真发出去了，但 QQ 显示「发送者版本过低」——第三次复现原版 Stellar 2026-10 的两次记录，属于 QQ 客户端版本门，发送端无法绕开。
- **改动**：`bili(action="share_to_qq")` 默认只发「标题+链接」纯文本；只有显式 `card:true` 才试 structmsg 卡片，失败仍自动退回文本并带 `cardError`。help/registry 同步写明「旧版 QQ 会显示发送者版本过低，别默认用」。
- **验证**：Test 61 改为两条断言（默认路径不碰卡片；card:true 才调 share_card 且带 token、失败退回）；本机与远端 `npm test` **62/62**；部署 22:50:56 重启（active）。

### 修 QQ 卡片分享：漏传会话令牌（2026-12-12 22:47 已部署重启）
- **现象**：Cetus 反复说「卡片分享不了，只能发链接」，14:43 四次 `bili share_to_qq`（ok true/true/false/true），给主人重复发了几条链接。
- **根因**：`tools/bili/index.js` 调 `qq(action="share_card")` 时没带 `token`，而 `tools/qq/index.js:77 requireSessionAuth()` 在「当前会话 → 自己会话」这条路上要求令牌 → 每次抛「会话令牌无效或缺失」→ 被 catch 吞掉 → 静默退回纯文本。
- **修复**：`st`（会话令牌）提前计算，卡片调用带 `token: st`；Test 61 增加断言「share_card 必须带 token」。
- **验证**：`node --check` 通过；本机与远端 `npm test` 均 **62/62**；部署 22:47:02 重启（active），grep `token: st,` = 2。
- **仍未验证**：卡片能否在 QQ 客户端渲染（版本门，见 PITFALLS #052）——需要真机看一眼。

### 「好友爱看」= 公开推荐流（对齐 Vela 口径，2026-12-12 22:38 已部署重启）
- **为什么 Vela 能看**：Vela 的「好友爱看」不是视频 tab，而是 SnowLuma 的 `get_qzone_public_feeds`（公开推荐动态流），并配了 20:30 的每日 tick 与 `state/qzone-public-day.json` 账本。Lite 早就有 `qzone(action="public_feeds")` 这一路，只是提示词从没告诉过她「好友爱看=public_feeds」。
- **改动**：`tools/help.js`（明确「好友爱看 = public_feeds(num=10)」，好友主页说说用 feeds/list scope=friends，视频 tab 没接口）、`tools/registry.js`（qzone 描述同口径）、`core/autonomy/engine.js`（空白回合第 5 条建议给出 `qzone({action:"public_feeds", num:10})` 与 `feeds`）。**按主人要求保持自主：只给可选建议，不加定时任务、不设每日规定。**
- **验证**：生产用工具实调 `public_feeds` → `count=3`，每条含正文/图片/点赞数/评论数（如「每日审美积累」9 图、点赞 21197），并写入「好友爱看」当天见闻；探针产生的 3 条测试条目已从当天足迹池清掉（10 条真实数据保留）。
- **部署**：2026-12-12 22:38:51 重启（active）；备份 `/root/stellar-lite-pre-20261213-0000-qzone-public.tgz`（433598B）；本机 `data/backups/code-backup-20261212-2358-qzone-public-parity/`；`node --check` 全过、`npm test` **62/62**。

### 「好友爱看」口径修正：说说可读、视频流无接口（2026-12-12 22:35 已部署重启）
- **现象**：Cetus 对主人说「好友爱看那个视频流打不开」。查证：她其实**读得到好友说说**（22:30:53 `tool_use action=feeds ok=true 5241ms`，随后的回话引用了 Vela 的说说），读不到的是 QQ 空间里独立的「好友爱看」**视频流板块**。
- **证据**：SnowLuma 只暴露说说类 action（`get_qzone_feeds`/`get_qzone_public_feeds`/`get_qzone_home_feeds`/`get_qzone_feed_detail`…），没有任何视频流 action；`get_qzone_public_capabilities` 返回 `friend_feeds_mod=0`、`ffm_split_submod=0`、`enable_recommend_tab=false`。
- **改动**：`tools/help.js` qzone 主题写明「读的是好友说说动态；『好友爱看』视频流没有接口，别承诺」；`tools/registry.js` qzone 描述同口径；控制台页面区块改名「好友空间 · 说说动态」并注明视频流不可读。
- **部署后活体验证**：`/api/qzone/today` 返回 **count=10** —— 她 22:30 那次真实读取已经把好友说说（正文/图片/点赞状态）落进今日池，页面能直接看到。
- 验证：`node --check` 通过、页面 import 通过、`npm test` **62/62**；重启 22:35:02（active）。备份 `/root/stellar-lite-pre-20261212-2350-qzone-clarity.tgz`（433349B）、本机 `data/backups/code-backup-20261212-2345-qzone-clarity/`。

### 「好友爱看」足迹进控制台 + B站视频可发 QQ 卡片（2026-12-12 23:10 已部署 ECS 并重启 22:29:21）
- **好友爱看足迹**：她读完好友动态（`qzone feeds` / `list scope=friends|person` / `public_feeds`）就自动存进 `data/qzone/seen-pool/<日期>/`：正文、作者、时间、评论数、图片（每条最多 2 张真下载）、她是否点赞/评论。控制台「B站今日」页新增「好友爱看 · 动态」区：文字 + 图片 + 点赞/评论徽标 + 「看评论」按需拉该说说的评论；跨天自动清。
- **生产实测她本来就能刷**：`/api/qzone/live?scope=friends` 返回 3 条好友动态（含图片、likeCount），所以不存在「刷不了」；问题只是**没留痕、没页面、提示里没让她去看**（空白回合建议第 5 条上一轮已加 `qzone feeds`）。
- **QQ 卡片分享**：新增 `qq(action="share_card")`（SnowLuma `share` 段 → `com.tencent.structmsg` 新闻卡）；`bili(action="share_to_qq")` 改成**先发卡片、失败自动退回「标题+链接」纯文本**并在返回值标 `card:false + cardError`。注意：原版 Stellar 2026-10 两次真机实测 structmsg 卡被 QQ 版本门挡住（「发送者版本过低/无法展示内容」），B站小程序卡也已下架，所以卡片能否渲染仍需真机确认。
- **验证**：`npm test` **62/62**（Test 60 足迹池与 qzone 落盘、Test 61 share 段结构 + 卡片失败兜底）；相关文件 `node --check` 全过。
- **部署**：2026-12-12 22:29:21 ECS 重启（active、NRestarts=0）；上传 9 文件（含新增 `tools/qzone/seen-pool.mjs`），远端 `node --check` 全过、远端 `test-all` **62/62**；备份 `/root/stellar-lite-pre-20261212-2325-qzone-seen-card.tgz`（551024B）。
- **生产探针**：`/api/qzone/today` 200（count=0，等她真翻一次）、`/api/bili/today` 200、`/api/qzone/thread?tid=__none__` 400（合理报错）、`/api/status` `wsConnected=true/good=true`。

### 控制台「B站今日」页 + 见闻区补齐（2026-12-12 22:35 已部署 ECS 并重启 22:14:32）
- **今天刷过的视频**：`bili(action="debrief")` 看完一条就把「标题 + 作者 + 封面」记进 `data/bili/watch-pool/<日期>/`（封面真下载到 `covers/`；只留当天，任何读写都顺手清掉别的日期）。控制台新增**B站今日**页（导航「日常」组）：封面墙 + 标题 + UP + 时间，并标出**是否点赞 / 是否评论**。
- **Cetus 能直接用这些封面**：新动作 `bili(action="today")` 返回当天列表与封面本地路径，可直接 `qq(action="send_image", filePath=封面)` 或给说说配图；控制台封面走 `/api/bili/cover?day=&bvid=`。
- **点赞/评论状态**：`triple` 成功记 `liked`，`comment_post` 成功记 `commented`（+评论文本），回填到当天同一条记录。
- **见闻区为什么一直是空的**：① `core/inbox/store.js` 调了不存在的 `memoryService.saveZoneNote`（被 typeof 守卫静默跳过）→ 归档时的 B站/空间汇总一条都没写；② 空间只有「发说说」才写 zone，看好友动态从不写；③ 记忆工具只有 `zone_notes`（读）没有写动作，她根本没法自己记；④ 锚点 `String(对象)` 存成了 `[object Object]`。
- **修法**：inbox 改调 `upsertDailyZoneNote`；新增 `memory(action="zone_save")`（她可自己写见闻，<6 字会被拒）；`insertZoneNote` 锚点保留结构（bvid/title 等）；新增 `upsertDailyZoneNote`（同 zone+同天+同 source 只留一条，后写覆盖）；`qzone` 读完好友动态/公开动态自动记一条「好友爱看」当日见闻（scope=mine/owner 不记）。
- **验证**：11 个 JS + 新页面 `node --check`/`import` 全过；`npm test` **60/60**（新增 Test 59）；冒烟 `public_feeds` 记 1 条、`list scope=mine` 不记、`bili today` 正常。
- **部署**：2026-12-12 22:14:32 ECS 重启（active、NRestarts=0）；上传 15 个文件（含 WS 修复 `triggers/qq-ws.js`）+ 补传 `scripts/tunnel-probe.mjs`/`scripts/tunnel.mjs`（远端 Test 58 依赖）；远端 `test-all` **60/60**；备份 `/root/stellar-lite-pre-20261212-2245-bili-today-zone.tgz`（542227B）。
- **生产探针**：`/api/bili/today` 200（`day=2026-12-12`、`count=0`，今天还没看视频）、`/api/bili/cover?bvid=__nope__` 404、`/api/status` `wsConnected=true/good=true`、`/api/memory/zones?zone=qzone` notes=0（等真实翻好友动态后自动写）。

### QQ WS 断线修复：隧道半开心跳探测 + 重连加速（2026-12-12 17:15，本机改完待部署）
- **现象**：17:01:39 WS 以 code=1006 断开，随后每分钟重连一次全部报 `Received network error or non-101 status code`，直到 17:07:42 才恢复（`reconnects=7`）。
- **根因**：家庭出口（移动网络）静默丢掉了反向 SSH 隧道的长连接——TCP 变成「半开」，本机写缓冲照样成功，所以 ssh2 的 `keepaliveInterval` 探测不出来；云上 3002/3003 仍由 sshd 监听，但转发通道打不开，WS 握手秒失败。直到 17:06:53 TCP 自己超时（`read ECONNRESET`）隧道才重连，17:07:03 恢复转发、17:07:42 WS 才连回。
- **修复**：新增 `scripts/tunnel-probe.mjs`（每 15 秒真跑一条 `echo`，8 秒无回包判定半开并主动 `conn.destroy()` 触发重连），`scripts/tunnel.mjs` 接入并收紧 `keepaliveInterval` 到 15s/2 次；`triggers/qq-ws.js` 看门狗 30s→10s、退避上限 30s→10s，隧道恢复后 WS 最多 10 秒内接回（原来要等 60 秒）。
- **验证**：`node --check` 3 文件全过；`npm test` **59/59**（新增 Test 58：健康连接不误杀、半开连接 40ms 超时判死一次、stop 后不再探测）。
- **未部署**：云端 `triggers/qq-ws.js` 需重启 ECS；本机 `scripts/tunnel*.mjs` 需重启隧道守护才生效（都要主人确认）。

### 空间自主放权：可自己逛好友空间、点赞、评论（2026-12-12 16:50 已部署 ECS 并重启 16:50:39）
- **需求**：用户在问卡上选「full：逛、点赞、评论都允许自主」，要求把 QQ 空间的自主行为从「只读随便看、写必须主人先开口」改成「逛/点赞/评论/发说说都可自主」，隐私闸保留。
- **7 处口径统一**：`tools/registry.js:156` qzone 首用提醒、`tools/help.js:41` qzone 主题、`core/security/safety-policy.js` 第 7 条（真正注入的运行时安全边界）、`core/brain/context-assembler.js:184` 回话提示行、`core/autonomy/engine.js` 空白回合第 5 条建议（新增「去 QQ 空间转转」）、`data/characters/cetus/persona.md:8`、`data/safety-boundary.md:9`。所有「严禁主动点赞评论 / 仅在主人明确要求时」的旧措辞已清除。
- **边界未动**：`tools/qzone/index.js:331` 的「非主人且非自主回合」审批与报错「仅在主人明确指令时允许执行 QQ 空间写操作」原样保留；`capabilities.qzoneReact` 开关、`assertOutboundSafe` 隐私闸、`go: true` 演练机制不变。
- **验证**：5 个 JS `node --check` 全过；`npm test` **58/58 passed**（Test 13 只断言非主人越权被拒，守卫未改，不受影响）。
- **部署**：2026-12-12 16:50:39 ECS 重启（active、NRestarts=0），5 个代码文件装到 `/opt/stellar-lite`、2 个数据文件装到 `/var/lib/stellar-lite`（`safety-boundary.md`、`characters/cetus/persona.md`，按原属主 stellar:stellar 666）；远端 `node --check` 全过、远端 `test-all` **58/58 passed**；远端备份 `/root/stellar-lite-pre-20261212-1650-qzone-code.tgz`（432499B）与 `-qzone-data.tgz`（3833B）。
- **生产探针**：`/api/status` 401（服务在跑）；`grep -c` 六处新文案各 = 1（registry「可以自主逛好友空间」、safety-policy「主动与防刷屏底线」、engine「去 QQ 空间转转」、prod persona「逛好友的 QQ 空间」、prod safety-boundary「逛空间与空间写操作」、context-assembler「可自主逛空间、点赞评论」）。

### 上下文时钟行 + 官方搜索优先（2026-12-12 11:43 已部署 ECS 并重启）
- **每轮带时间**：新增 `core/time-format.js`（北京时间纯函数），`buildEventUserTurn` 在用户消息最顶部写 `【现在】2026-12-12 星期六 11:38:31（北京时间 UTC+08:00）｜昨天=… 前天=…`；最新未读每行带 `[今天 10:04]` / `[昨天…]` / `[12-08 …]`。静态 system prompt 一字未动，KV-Cache 命中不受影响；历史里仍只存干净事件。
- **时间表达统一**：自主提示的 `【当前时间】`、targets 的 `lastAt` 与 recentActions 一律走同一套 `nowLine/memoryTime`，不再各写各的 `toLocaleString`。
- **只读时钟**：`qq(action="now")` 返回 date/time/weekday/timeZone/utcOffset/昨天/前天与现成 `line`，可 `at` 注入；不吃权限、不写数据。
- **搜索**：`web(action="search")` 顺序改为 deepseek-api → anysearch → bing；新增查询归一化（去客套/去问号/本月→具体年月/截断 100 字）、5 分钟 64 条缓存、Key 三级回落（config → env → DSH 凭据），一路失败继续下一路并带 `fallbackFrom`。
- **验证**：9 个文件 `node --check` 全过；`npm test` **58/58 passed**（新增 Test 55/56/57）；活体只读：搜索 `provider=deepseek-api count=4 415ms`，同问法加「？」→ `cached=true 0ms`。
- **部署**：2026-12-12 11:43:28 ECS `/opt/stellar-lite` 替换 9 个文件（含新增 `core/time-format.js`）并重启，active、NRestarts=0；远端 `node --check` 全过、`test-all` **58/58 passed**；远端备份 `/root/stellar-lite-pre-20261212-1145-clock-search-code.tgz`（427128B）。
- **生产自检**：`resolveSearchApiKey` → `source=config`；`web(search)` → `provider=deepseek-api 335ms`，同问法加「？」→ `cached=true 1ms`。

### 自主时间三件改造：空转退避、可读全部记忆、空白回合给事做（2026-12-12 11:00，已部署 ECS 并重启）
- **退避**：空白回合连续没产出时自主活动间隔按 15→30→60→120 分钟加倍（上限可配 `autonomy.maxIdleTickMinutes`，默认 120），一有工具产出或真实对话立刻回到 15 分钟，并且当轮就重排。
- **记忆**：自主空白回合现在能读她自己全部对话话题（catalog / search / read_topic），不再出现「索引给了 id 却提示无权读取」；写入、晋升与事实隐私仍按原边界。
- **产出路径**：空白回合的提示从「没有新东西」改成 5 条可做之事（翻记忆、写观察笔记、补记没说完的话、自己看点什么、也可以不做），并明确「没人回你也算完成」。
- **验证**：`node --check` 5 文件全过；行为脚本 29/29；`npm test` 55/55。
- **部署**：2026-12-12 11:00:28 ECS `/opt/stellar-lite` 替换 5 个文件并重启（active、NRestarts=0）；远端备份 `/root/stellar-lite-pre-20261212-1100-autonomy-code.tgz`（518728B）；远端 `node --check` 全过、`test-all` 55/55 passed。
- **活体核验**：`GET /api/brain/autonomy` 返回 `config.maxIdleTickMinutes=120`、`store.idleStreak=0`、`lastPlan{base:15,minutes:15,streak:0,cap:120}`，新字段由运行中的新进程返回。

### A 方案：去掉“必须主人先开口”的行为许可（2026-12-12 02:21，已上传并重启）
- core/security/guards.js 的 checkPermission 增加 allowAutonomySelf 显式例外；B站/空间/小镇写操作允许 autonomySelf，不再要求主人先开口。
- data/safety-boundary.md 与 data/characters/cetus/persona.md 改为“不需要主人先开口”，保留隐私/密钥、不可逆操作与 1.5 元预算；notepad、memory 私有分支、privacy 断言未放开。
- 本地 55/55；远端备份 /root/stellar-lite-pre-20261212-0221-a-code.tgz（71K）与 ...-data.tgz（4.0K）；远端 5 个 JS check 全过、test-all 55/55。
- ECS 于 2026-12-12 02:21:23 重启，active、NRestarts=0；/api/status、/api/brain/mind、/api/brain/autonomy、/api/notes/stats 全 200。生产 autonomy 当前 enabled=true、mode=free、dryRun=false（用户此前在控制台开启），重启后 total=0，下一 tick 才会真实执行。
### 生产已重启：新代码加载，API/控制台核验通过（2026-12-12 02:04）
- ECS `stellar-lite` 于 `2026-12-12 02:03:51` 重启成功，`systemctl is-active=active`、`NRestarts=0`。
- 重启后 `/api/status`、`/api/brain/mind`、`/api/brain/autonomy`、`/api/notes/stats` 全部 200；QQ `loggedIn:true, wsConnected:true, selfId:<bot-qq>`；notes 统计 `0 条 / 256MB 上限`。
- 生产默认：`autonomy.enabled=false`、`mode=free`、`dryRun=true`、`maxTotalPerDay=5`、`total=0`；不会自己主动行动，需在控制台手动开启。
- 远端备份：`/root/stellar-lite-pre-20261212-0205-code.tgz`、`/root/stellar-lite-pre-20261212-0205-data.tgz`。
### 云端上传：代码 + 数据文件已到 ECS，远端 54/54（2026-12-12 02:02，已被 02:04 重启快照取代）
- 已备份远端旧代码/数据：/root/stellar-lite-pre-20261212-0205-code.tgz（488K）、/root/stellar-lite-pre-20261212-0205-data.tgz（3.9K）。
- 上传代码包 531303B 到 /opt/stellar-lite（core/tools/triggers/console/scripts/config.example.json）与数据包 4015B 到 /var/lib/stellar-lite（safety-boundary.md、characters/cetus/persona.md）；远端 26 个 JS node --check 全过，node scripts/test-all.mjs 54/54 passed。
- **未重启** systemctl：生产仍是 2026-12-09 启动的旧进程；新的 autonomy/notes API 要重启后才加载，静态页文件已上传但后端接口暂不可用。远端 systemctl is-active=active。
- 本地预算 1.5/笔记/自由活动/控制台页面均已在本机验证；生产重启需用户确认。
### 自主发起改为“自由活动回合”（2026-12-12 02:15，本机完成，未部署）
- **不再预决策“要不要找人”**：autonomy 默认 mode=free；free 模式不再调用 should_act/target/seed，而是入队一个无目标、无任务的事件（autonomySelf=true、toolsEnabled=true），让她自己决定用 notes/bili/web/qq 还是什么都不做。联系人模式保留为 mode=contact。
- **权限隔离**：AgentLoop 增加 autonomySelf；QQ 工具在 autonomySelf 且无当前会话时只允许白名单目标、不要求目标 token；发送成功后用共享 AutonomyStore 计每人/全局每日 5 次。notepad 等 owner-only 工具仍拒绝。
- **控制台**：心智页增加“模式：自由活动 / 联系人模式”选择。
- **验证**：node --check 全过；full test 54/54 passed（Test 52 free_turn 无 LLM 预决策、autonomySelf=true；Test 53 QQ 白名单/配额）。未执行真实 free turn，未发 QQ，未部署。
- **回滚**：data/backups/code-backup-20261212-0145-free-activity/（9 个改动前重建版）；或把 config.autonomy.mode 改回 contact。

### 1.5 元/日硬预算 + Cetus 独立笔记 + 控制台观察页（2026-12-12 02:00，本机完成，未部署）
- **1.5 元硬隔断**：core/brain/usage-ledger.js 新增 HARD_DAILY_LIMIT_CNY=1.5 与 effectiveDailyLimit；checkBudget 在分类/单人限制之前先过总硬上限，超过直接 allowed:false，模型调用前即中止。config.example.json/data/config.json 的 budget 同步为 1.5。
- **Cetus 私人笔记**：新增 core/notes/store.js（data/cetus-notes，notes/<id>.md + index.json，总量 256MB，标题/数量不限，可读/写/改/删/搜索/分段读）与 tools/notes/index.js；注册为 notes 工具并加入默认常用列，tools/help.js 增加 notes 主题。工具说明不包含控制台/主人查看。
- **控制台观察页**：新增 GET /api/notes、/api/notes/stats、/api/notes/detail 与 console/public/js/pages/notes.js；开发者面板/移动抽屉加入口；页面只读列表、正文、搜索和加载更多，不提供修改/删除。
- **验证**：node --check 全过；node scripts/test-all.mjs 52/52 passed（新增 Test 49 硬预算、Test 50 256MB 笔记 CRUD、Test 51 notes 工具注册）；notes API 200。未做真实浏览器点击/截图，未部署 ECS。
- **备份**：data/backups/code-backup-20261212-0200-budget-notes/（10 个改动前文件字节一致）。

### 控制台新增“心智与自主发起”页面（2026-12-12 01:35，本机完成，未部署）
- **新增控制台页面**：console/public/js/pages/mind.js 展示 mood/affect、自我叙事、commitments、最近反刍、schema、习惯、未完成意图、appraisal 与自主历史；支持开关 enabled/dryRun、调配额/静默/冷却、手动 dry-run、提交 praise/reprimand/ignore 反馈。
- **入口与路由**：console/public/index.html 桌面开发者面板与移动抽屉各加“心智与自主发起”；console/public/js/app.js 注册 PAGES.mind（dev: true）。
- **验证**：页面/app.js node --check 通过；GET /api/brain/mind、GET/POST /api/brain/autonomy、POST /api/brain/mind/feedback 均 200；全量 49/49 passed。**未做真实浏览器点击/截图验证**；静态资源刷新即生效，无需重启。
- **备份**：data/backups/code-backup-20261212-0135-console-mind-page/（index.html/app.js 改动前重构版；mind.js 为新增）。

### Cetus 心智层 v0：appraisal / 情绪 / 自我叙事 / schema / 习惯 / 意图（2026-12-12 01:30，本机完成，未部署）
- **新增心智层**：core/mind/{affect,habit,self-model,store,engine,index}.js。appraisal 产生情绪与 mood；自我叙事保存稳定 traits 与可变 commitments；schema 支持正/负反馈增减；habit 用 strength + inhibition + 衰减 + 概率，支持“先降频、多次斥责才改”的渐进曲线；意图、rumination 与 mind snapshot 注入自主发起提示。
- **接入**：core/app.js 构造/启停 MindEngine 并传给 AutonomyEngine；core/autonomy/prompt.js 增加“你此刻的状态”块；core/autonomy/engine.js 注入 mind snapshot、行动后记录 intention；triggers/qq-ws.js 的入站消息调用 mind.observeIncoming，主人斥责会更新 mood/commitment；console/routes/brain.js 新增 GET /api/brain/mind 与 POST /api/brain/mind/feedback。
- **验证**：本机 node --check 全过；node scripts/test-all.mjs 49/49 passed（新增 Test 47 appraisal/mood/猫娘习惯曲线、Test 48 mind/self/prompt 集成）；真实模型 dry-run 返回 no_action，未发 QQ。生产未部署。

### Cetus 自主发起最小闭环（2026-12-12 01:15，本机完成，未部署）
- **新增自主发起引擎**：新增 [core/autonomy/store.js](core/autonomy/store.js)、[core/autonomy/prompt.js](core/autonomy/prompt.js)、[core/autonomy/engine.js](core/autonomy/engine.js)、[core/autonomy/index.js](core/autonomy/index.js)。引擎按固定 tick 检查空闲时间，读取最近记忆与可联系对象，让模型输出结构化的 should_act / target / thought / seed / confidence，再由规则层做白名单、每人每天 5 次、全局每天 5 次、最短间隔 120 分钟、静默时段 23:30–08:30 与 dry-run 判定；通过后只向 EventBus 入队，由现有 AgentLoop 用 QQ 工具说话、Outbox 发送，不在引擎里硬编码任何具体话题或“刷到视频就提问”的脚本。
- **接入与配置**：[core/app.js](core/app.js) 构造/启停 AutonomyEngine；[config.example.json](config.example.json) 新增 autonomy 段，默认 enabled=false、dryRun=true，确认安全后再经控制台开启；[console/routes/brain.js](console/routes/brain.js) 新增 GET/POST /api/brain/autonomy 与 POST /api/brain/autonomy/run，可查看状态、改配额/静默时段/开关、手动 dry-run。
- **安全边界与人设修正**：[data/safety-boundary.md](data/safety-boundary.md) 与 [data/characters/cetus/persona.md](data/characters/cetus/persona.md) 增加“自主时间”例外：只在 autonomy 引擎启用、目标在白名单、每日上限与静默时段内允许主动联系；QQ 空间/B站等写操作仍然禁止。
- **验证**：本机 7 个改动/新增 JS 文件 node --check 全过；node scripts/test-all.mjs 47/47 passed（新增 Test 45 配额/静默/解析、Test 46 dry-run/入队/日上限）；真实模型 dry-run 返回 no_action，理由为“凌晨 1 点找谁都不合适”，未发送任何 QQ 消息；GET /api/brain/autonomy 经 mock 响应返回 200。
- **未验证/未部署**：尚未同步云端 ECS，尚未在真实 QQ 上执行一次受控自主发起；生产重启需用户确认。备份：data/backups/code-backup-20261212-0120-autonomy/（6 个原件字节一致 + qq-ws 改动前重建版）。

### Cetus 发图支持 URL / base64 / data URI，并完成云端上线与真实发图验证（2026-12-09 12:32）
- **发图不再只认本地路径**：[`tools/qq/index.js`](tools/qq/index.js) 的 `send_image` 新增 `loadOutboundImage()`，支持 `http(s)` 图片地址、`base64://`、`data:image/...;base64,` 与本地 `filePath`；网络抓取走 `safeFetchBuffer` 并统一做 8MB 上限与 PNG/JPEG/GIF/WebP 魔数校验，失败给出明确中文错误。同步更新 [`tools/help.js`](tools/help.js) 与 [`core/brain/context-assembler.js`](core/brain/context-assembler.js) 的提示，[`scripts/test-all.mjs`](scripts/test-all.mjs) 新增 URL/base64/data URI 与回环地址拒绝用例。
- **已验证**：本地与云端 ECS 均 `45/45 passed`；经生产控制台让 Cetus 直接发 `https://httpbin.org/image/png` 到主人私聊，`send_image` 返回 `ok:true`、`messageId:1357103963`、`source` 为该 URL，Cetus 随后回复「图发出去了，用的是 url，没存盘也成功」。


### 群聊主动接话恢复：测试群A 放行 + 25% 主动概率（2026-12-08 10:45）
- **群消息不再被静默丢弃**：生产配置 `qq.allowGroups` 由 `[]` 改为 `["8888000102"]` 并在控制台登记「测试群A」，群消息现会正常进入会话；该群唤醒概率设为 **25%**（被 @、叫名字、问句仍必回）。
- **已验证**：主人未 @ 说「今天好冷>_<」，Cetus 6 秒内回复「降温了，多穿点」；随后 Vela 两条群消息也正常入库未丢。配置写入即生效、**无需重启**；本轮**未改任何代码**，本机仓库与云端 ECS 代码均未变动。

### Cetus 跨会话发群消息授权修复 + 群聊同步/身份/发图/记忆全量同步云端 ECS（2026-12-08 00:08）
- **跨会话发群消息根因修复**：
  1. [`tools/qq/index.js`](tools/qq/index.js)：排查云端线上会话与 `tools.jsonl` 后定位主根因——主人在私聊或控制台让 Cetus 往群里发消息时，`executeQq` 强行用目标群的随机 `agentToken` 核验导致必报「会话令牌无效或缺失」，且 `args.target` 会静默退回当前私聊 `ctx.conversationKey`、`group_<群号>` 会污染 `social-v2.json`。现新增 `normalizeConversationKey()`（自动纠偏 `group_`/`private_` 下划线并校验合法格式）、`act !== 'todo'` 时支持 `args.target`/`args.groupId`/`args.group_id`、新增 `requireSessionAuth()`（主人跨会话允许当前主人令牌或省略 `token`，非主人跨会话严格拒签；同会话仍要求本会话 `agentToken`），且跨会话 `reply_and_finish` 不误关闭目标群。
  2. [`core/brain/agent-loop.js`](core/brain/agent-loop.js)：`qqReplied` 仅在发送目标等于当前 `conversationKey` 时置 `true`，避免跨会话发群消息后误判已回复当前私聊。
  3. [`tools/help.js`](tools/help.js) 与 [`tools/registry.js`](tools/registry.js)：补充主人跨会话发群/好友消息的参数与令牌说明；[`scripts/test-all.mjs`](scripts/test-all.mjs) 新增 Test 44 回归校验（`45/45 passed`）。
- **云端 ECS 全量上线**：将本轮与 23:42 群聊同步/群白名单/发图/身份/记忆共 12 个差异文件备份后上传 ECS `/opt/stellar-lite/`（`MD5_MATCH=12/12`），远端 `45/45 passed` 后安全重启 `stellar-lite`（`active`、`wsConnected: true`、`httpOnline: true`、`loggedIn: true`、`groupsKeyPresent: true`）；生产 `qq.allowGroups` 保持未擅自改动，供用户在控制台点「一键同步通讯录」后按需打开群白名单。

### Cetus 通讯录群聊同步 + 群白名单 + 群聊身份/发图/记忆全链路修复（2026-12-07 23:42，本机完成；已于 2026-12-08 00:08 同步 ECS）
- **通讯录群聊同步与群白名单**：[`tools/qq/onebot.js`](tools/qq/onebot.js) 新增 `getGroupList()`；[`tools/qq/contacts.js`](tools/qq/contacts.js) 新增 `normalizeGroup` / `normalizeGroups` / `mergeGroups` / `toggleAllowGroup`；[`console/routes/channels.js`](console/routes/channels.js) 让 `POST /api/qq/contacts/sync` 同时拉取好友与群聊并保留备注与白名单标记（群接口失败独立透出 `groupError` 不静默吞错），新增 `POST /api/qq/groups`、`/api/qq/groups/delete`、`/api/qq/groups/whitelist` 及 `/api/qq/summary` `groups`/`whitelist.allowGroups` 返回，修改个人联系人时不再丢失已存群聊；[`console/public/js/pages/channels.js`](console/public/js/pages/channels.js) 新增「QQ 群聊」展示、手动保存、群白名单开关与删除。
- **群聊三大功能缺口补齐**：
  1. **发图与表情跨主机兼容**：[`tools/qq/index.js`](tools/qq/index.js) 为 `send_image` 与 `sticker_send` / `reply_and_finish(stickerId)` 改为本地读图转 `base64://`（修复云端 ECS `/var/lib/...` 路径发给本机 SnowLuma 无效的问题），放行角色图片夹 `characters/<id>/images/` 并将 `send_image` 写入 `memoryService.appendSelf`；
  2. **群名与说话人身份识别**：[`core/brain/context-assembler.js`](core/brain/context-assembler.js) + [`core/brain/agent-loop.js`](core/brain/agent-loop.js) + [`triggers/qq-ws.js`](triggers/qq-ws.js) 注入 `群名=`、群内未读 `[主人]` / 通讯录 `[姓名/关系]` 标签，并修复群/私聊拍一拍只剩裸 QQ 号问题；
  3. **群内发言人公开事实召回**：[`core/memory/service.js`](core/memory/service.js) 在 `group:<群号>` 轻索引中合并当前发言人 `privacy='normal'` 的公开事实（严格屏蔽 `private`/`secret`）。

### 云端 ECS 安装静态 FFmpeg 7.0.2（支持 QQ 空间 AVIF 配图转 JPEG 视觉识读）（2026-12-07 21:54）
- **云端环境补齐**：针对 Ubuntu 22.04 APT 默认 `ffmpeg 4.4.2`（`/usr/bin/ffmpeg`）实测无法解复用 `ftypavif` 静态图（报 `moov atom not found`）的问题，经国内镜像下载并安装静态版 FFmpeg `7.0.2-static` 至云端 ECS `/usr/local/bin/ffmpeg`（自动优先于 `/usr/bin/ffmpeg`）；[`tools/qzone/index.js`](tools/qzone/index.js) 按 `PATH` 动态拉起，**无需重启** `stellar-lite` 即刻生效；已以 `stellar` 服务用户身份通过真实 `ftypavif` 样本管线转 JPEG 实测（详见 [`docs/changes/2026-12-07-ecs-ffmpeg.md`](docs/changes/2026-12-07-ecs-ffmpeg.md)）。

### 云端 ECS 代码全量同步与回归上线（2026-12-07 21:35）
- **本地改动同步至云端 ECS**：将此前在本机完成的记忆调取精确度与省 Token 四层优化（A–D：[`core/memory/memory-db.js`](core/memory/memory-db.js)、[`core/memory/memory-facts.js`](core/memory/memory-facts.js)、[`core/memory/memory-worker.js`](core/memory/memory-worker.js)、[`core/memory/service.js`](core/memory/service.js)、[`core/brain/context-assembler.js`](core/brain/context-assembler.js)、[`core/brain/agent-loop.js`](core/brain/agent-loop.js)、[`tools/memory/index.js`](tools/memory/index.js)）以及 QQ 空间读取他人动态/带图评论修复（[`tools/qzone/index.js`](tools/qzone/index.js)、[`tools/help.js`](tools/help.js)）和对应测试脚本共 13 个差异文件全量上传至云端 ECS，校验 `MD5_MATCH=13/13`、远端 `test-memory-precision-token`（`4/4`）与 `test-all`（`43/43`）全部通过后重启服务上线（`systemctl is-active` = `active`、`wsConnected: true`、`httpOnline: true`、`loggedIn: true`；详见 [`docs/changes/2026-12-07-ecs-sync.md`](docs/changes/2026-12-07-ecs-sync.md)）。

### QQ 空间读取他人动态与评论/说说图片修复（2026-12-07 21:05）
- **好友动态与评论可读**：[`tools/qzone/index.js`](tools/qzone/index.js) 弃用不可靠的旧好友流，改为逐好友读取 `get_qzone_home_feeds` 聚合（自动跳过虚拟设备、逐好友失败可见），正文/图片/点赞数/评论数结构化返回；`detail/card` 正确解析富文本评论、评论图片与楼中楼，并默认附带正文与评论视觉图。
- **点赞与带图评论可用**：点赞/评论他人说说自动解析 `target_uin`，评论与发说说支持 `image/images[]` 并以 `base64://` 直传（不再依赖本机 `file://` 路径）；`m.qpic.cn` 的 AVIF 图片用本机 `ffmpeg` 转 JPEG 供视觉模型读取；同步更新 [`tools/help.js`](tools/help.js) 与回归测试（详见 [`docs/changes/2026-12-07-qzone-read-others.md`](docs/changes/2026-12-07-qzone-read-others.md)）。

### 规范文档对齐云端部署形态 + WORKFLOW 增补「拿不准先问用户」（2026-12-07 20:40）
- **规约滞后性修正**：[`AGENTS.md`](AGENTS.md) 把「本机 `3400` 主实例」更新为「云端 ECS 生产主实例 + 本机 `3401` 控制台隧道」，重写铁律 9 的安全重启边界（本机走 `service:restart`、云端走 ECS `systemctl` 且需用户确认、禁止泛杀 SnowLuma），端口矩阵补 `3401` 隧道与云端 `3400`，并修正 `scripts/` 清单与 `characters/cetus` 人设路径；[`docs/WORKFLOW.md`](docs/WORKFLOW.md) 同步生效层级与验收口径，新增 §2「拿不准先问用户（硬性要求）」；[`README.md`](README.md) 流水线条目同步。
- 纯文档改动，无代码/配置/账号变更，无需重启任何实例（详见 [`docs/changes/2026-12-07-docs-deployment-sync.md`](docs/changes/2026-12-07-docs-deployment-sync.md)）。

### 记忆调取精确度与省 Token 双端对齐（2026-12-07 18:40）
- **同源核心对齐与检索精度提升**：[`core/memory/memory-db.js`](core/memory/memory-db.js) 新增轻量高频生活同义/上位词表（`SEARCH_SYNONYM_INDEX`、`expandSearchTokens`，原词 `1.0x`、同义扩展 `0.6x`）、中文长句词表整词优先分词、基于命中摘录的 `extractHitSnippet`、`searchFacts()` 整串+词数+权重相关性重排、`search()` `audience` 隐私隔离与 `readTopic({ query })` 长话题命中句窗口切片；[`core/memory/memory-facts.js`](core/memory/memory-facts.js) 同步 `都?过敏` 与末尾「都」清理；[`core/memory/memory-worker.js`](core/memory/memory-worker.js) 在 `runDream` 中附带产出 `keywords` 同义检索词并存入 `search_doc`（保留正文可读性）。
- **省 Token 折叠与动态置顶**：[`core/memory/service.js`](core/memory/service.js)、[`core/brain/context-assembler.js`](core/brain/context-assembler.js) 与 [`core/brain/agent-loop.js`](core/brain/agent-loop.js) 实现近 2 轮实体补全（解决短代词追问）、动态命中事实置顶、纯寒暄静音、`foldState` 8 轮会话静态记忆增量折叠及摘要级 2 条高分预召回；[`tools/memory/index.js`](tools/memory/index.js) 返回紧凑命中摘录并透传 `read_topic` 的 `query` 切片参数（[`scripts/test-memory-precision-token.mjs`](scripts/test-memory-precision-token.mjs) `4/4`，[`scripts/test-all.mjs`](scripts/test-all.mjs) `42/42` 全绿）。

### 记忆系统准确性全面升级与全栈 Token/性能/防阻塞优化（2026-12-07 12:35）
- **记忆准确性全面修复**：重构 [`core/memory/memory-facts.js`](core/memory/memory-facts.js)（分句主语过滤防“我妈/室友”误抽、停用口头禅与过去时逆转、多槽位标签防 `allergy`/`like`/`dislike` 互相覆盖、补齐农历生日/`不太能吃`/`忌口`/`喊我`）；修复 [`core/memory/service.js`](core/memory/service.js) 与 [`core/memory/memory-worker.js`](core/memory/memory-worker.js) 群聊事实按 `speaker_id` 归属；重写 [`core/memory/memory-db.js`](core/memory/memory-db.js) `tokenizeSearchQuery` 与混合检索 `search` / `searchFacts` / `tools/memory/index.js`（标点与口语停用清洗、FTS5 `OR` + 两字 bigram 召回、相关性排序并将 `profile` 置后兜底）、打通 `scope="owner"` 主人跨会话与多人参与群话题直搜、严审非主人 `search_doc` 隐私隔离（防止 `private`/`secret` 事实/页/情景旁路泄漏）；升级 `syncFriendFacts` 过滤自身账号与 `我的手机`/`我的Pad`/`我的电脑` 等虚拟设备并幂等清理历史噪声；改善 `autoTitle` 非寒暄选句、`buildLightIndex` 精简查法省 Token 并无触发词召回、`runDream` `promoted` 零碎真实落入 `fact`、`pruneWindow` 跳过空垃圾文件，并将控制台 `owner:private` 对话接入长期记忆落盘。
- **全栈 Token、Event Loop 防阻塞与控制台性能优化**：媒体子进程 [`tools/media/legacy-office.js`](tools/media/legacy-office.js) 与 [`tools/media/pdf-deep.js`](tools/media/pdf-deep.js) 由阻塞 `execFileSync` 改为异步 `execFileAsync` + 2 并发闸门 + 命令探测缓存；新增 [`core/tail-jsonl.js`](core/tail-jsonl.js) 为日志/Traces/Failures 提供 64KB 尾部 O(1) 倒读与 10MB 自动轮转；[`core/brain/usage-ledger.js`](core/brain/usage-ledger.js) 增量更新当日账本缓存；[`core/brain/session-store.js`](core/brain/session-store.js) 与 [`core/brain/agent-loop.js`](core/brain/agent-loop.js) 支持 `bucketSize: 3` 水桶式 KV-Cache 稳定折叠、只读工具同轮 `Promise.all` 并发执行及 `seenToolDocs` 上限淘汰，[`core/persona/index.js`](core/persona/index.js) / [`core/security/safety-policy.js`](core/security/safety-policy.js) / [`tools/registry.js`](tools/registry.js) 加入 mtime/版本号缓存；[`core/brain/llm-client.js`](core/brain/llm-client.js) 整包超时收敛至最多重试 1 次；[`core/social-v2/store.js`](core/social-v2/store.js) 80ms 合并落盘 + 停机 flush、[`triggers/event-bus.js`](triggers/event-bus.js) mtime 缓存与优雅停机 `drain()`、[`core/memory/memory-db.js`](core/memory/memory-db.js) SQLite `cache_size=-8000` 与 `wal_checkpoint(PASSIVE)`；[`console/http-util.js`](console/http-util.js) 增加 `ETag / 304` 与内置 `gzip` 压缩，[`console/public/js/app.js`](console/public/js/app.js) 切后台暂停轮询。同步完成 ECS 部署、线上噪声清理与 GitHub 双分支脱敏发布（`main` `1a4a7b7`、`feat/server-deploy` `2567ccd`）。

### 对齐原版 Batch 1+2：老式 Office / 深度 PDF+OCR / 超长文本分段读 / 联系表挑图 / 审批流与自然时间待办（2026-12-07 01:18）
- **Batch 1 文档深度能力对齐**：新增 [`tools/media/legacy-office.js`](tools/media/legacy-office.js)（支持 `.doc/.wps/.xls/.et/.ppt/.dps` 老式 OLE2/CFB 解析、加密报错防伪造与可选 LibreOffice/`antiword` 转换）、[`tools/media/pdf-deep.js`](tools/media/pdf-deep.js)（`pdf_outline` 目录提取、`pdf_read` 按章/页及 DeepSeek 官方 OCR/本地 `tesseract` 缓存识字、`pdf_figure` 经 `pdftoppm` 裁取插图 PNG 并直喂多模态）、[`core/brain/spill-store.js`](core/brain/spill-store.js) 与 `media(action="spill_read")`（长结果超过 18,000 字自动落盘分段续读），并在 `core/config.js` 纳入 `ocr.apiKey` 脱敏保护。
- **Batch 2 交互与协作对齐**：新增 [`tools/media/webimg-sheet.js`](tools/media/webimg-sheet.js)（`webimg_preload` 合成 `#1–#N` 编号联系表 PNG 挑图 + `webimg_pick` 按需保存）、[`tools/qq/todo-time.js`](tools/qq/todo-time.js)（待办支持「明天 09:00 / 30分钟后」自然时间、路由目标 `target`、`cancel` 与到期高优进收件箱）、[`core/security/approvals.js`](core/security/approvals.js)（非主人 Qzone/B站写操作提交 `apr_*` SHA-256 防篡改/防重放审批单，支持 QQ 私聊回复 `同意/拒绝 apr_*` 与控制台收件箱页面一键审批）；升级 `qzone_card` 卡片 URL/tid 解析与 4 图视觉及 `ask_owner` 双向回流原会话；同步修复 `console/routes/ops.js` 同秒快照目录冲突，并推送 GitHub 脱敏双分支（`main` `8d079db`、`feat/server-deploy` `b6a2c3c`）。

### 分层无上限工具体系、用户级轻量控制台与 GitHub 双分支同步（2026-12-07 00:15）
- **工具体系重构为「分层 + 不设上限 + 常用工具列」**：解除旧 10 工具上限并支持 `ToolRegistry.registerTool()` 无限扩展；默认将 `tool_help` / `tool_use` / `qq` / `memory` / `media` / `web` / `bili` 放入轻量常用工具列，`qzone` 空间能力正式归类到 `qq` 大类（`qq.qzone`）支持 `qq(action="qzone_*")` 转调，扩充工具通过 `tool_help` + `tool_use` 无损直调；新增 `/api/brain/tools` 与 `/api/brain/tools/frequent` 动态管理，同步更新 `core/brain/agent-loop.js` 的 `qqReplied` 识别与 `firstUseNotice` 追踪。
- **用户级轻量控制台 + 开发者面板**：控制台默认以面向日常使用的「用户模式」（首页互动卡片、专属对话窗、收件箱、记忆与人设、连接与能力、图片夹；手机端 5 格底栏）启动，将高频开关（加防误触编辑锁）、分层工具中心（`tools`）、大脑调试、小镇、运维、访问控制与紧急停机隔离进可随时切换的「开发者面板（`DEV`）」；修复并美化策略卡片、图片灯箱与二次确认弹窗。
- **桌面快捷连接与云端连接稳定性**：新增 `scripts/open-cloud-console.mjs` / `.vbs`、`console/public/icon.ico` 及桌面快捷方式 `Cetus 控制台.lnk`（安全优先复用隧道 `3401` 与 `console.remoteUrl`，绝不冲突拉起本地 `3400`）；云端 ECS 增加 `/etc/ssh/sshd_config.d/99-keepalive.conf` 解决断线重连后僵尸 `sshd` 占住 `3002/3003` 端口问题；修复 `test-all.mjs` 第 7 项在凌晨 `00:00–06:29` 的时间窗依赖并同步推送 GitHub 脱敏双分支（`main` `f62190f`、`feat/server-deploy` `ce5c9b0`）。

### Cetus 云端失联故障根治与原版 Stellar 新增工具移植（2026-12-06 23:08）
- **云端 DNS 冲突根治与调度退避止损**：定位云端 ECS 在接入 Tailscale 后，阿里云内网 DNS（`100.100.2.136/138`，位于 `100.64.0.0/10` CGNAT 段）回包被 `ts-input` 的 `!tailscale0 100.64.0.0/10 DROP` 规则丢弃导致 `ENOTFOUND api.deepseek.com`；已在 ECS 配置持久化 Netplan（`/etc/netplan/99-alidns.yaml`）与 `systemd-resolved`（`/etc/systemd/resolved.conf.d/10-alidns.conf`）使用阿里云公共 DNS `223.5.5.5 / 223.6.6.6`。同步为 `triggers/scheduler.js` 的 `pendingDream`/`pendingProfile`/`pendingInboxArchive` 增加 2 分钟起步、上限 30 分钟的指数退避，防止上游不可达时每 30 秒风暴重试；并修复 `core/social-v2/chat-guard.js` `times()` 窗口未透传调用方 `now` 导致的过天假红问题。
- **QQ 语音与音频文件（mp3 等）转写（保持 10 个静态网关工具不变）**：扩展 `triggers/qq-ws.js` 解析 `record` 段与文件 `busid`/`file_hash`、`core/social-v2/store.js` 落盘 `records`、`tools/qq/onebot.js` 增加 `getRecord` / `getRecordText` / `getPrivateFileUrl` / `getGroupFileUrl`，新增零外部依赖多级转写引擎 `tools/media/audio-transcribe.js`（QQ 语音直连 SnowLuma `get_record_text` → 裸 SILK 网关转 WAV → 兼容 HTTP ASR 接口/可选 `localCmd`，缺配置时明确返回 `audio.asr_not_configured` + 可行动提示）；接入 `qq(action="transcribe_audio")`、`qq.read_file` 音频自动路由及 `media(action="audio_transcribe" | "audio_status")`，`core/config.js` 将 `audio.asr.apiKey` 纳入密钥脱敏保护。
- **B站 `.srt` 字幕与故事板视频索引/追问**：`tools/bili/subtitles.js` 同步落盘标准整毫秒 `.srt` 字幕；新增 `tools/bili/video-index.js`（零 `ffmpeg`/`yt-dlp` 依赖，复用 B站官方 `videoshot` 故事板拼图 + 字幕章节 + `EVID_*` 证据切片与覆盖率统计），接入 `bili(action="video_index" | "video_query")`，支持按关键词/时间点返回文字证据与多模态故事板画面网格定位。
- **PDF 前置体检与防扫描件假 `ok`**：升级 `tools/media/doc-extract.js` 新增 `inspectPdfBuffer()`、每页可见字符均值校验（`<20` 字/页标为 `suspect_scan`）与 `startPage`/`endPage` 分页读取，接入 `media(action="pdf_check")`（小文本 PDF 一次直接返回正文，疑似扫描件明确阻断提示 OCR/截图），并同步更新 `tools/registry.js` 与 `tools/help.js`。

### 云端记忆与核心数据自动增量回传本地备份（2026-12-06 18:02）
- **WAL 安全云端回传备份（`scripts/cloud-backup.mjs`）**：新增 `npm run cloud:backup` / `cloud:backup:force`，复用 `scripts/maint/transport.mjs`（含 SSH 主机指纹固定）；先扫描云端白名单文件（含 `memory.db-wal`）计算远端指纹，无变更秒跳过；有变更时在云端以 `stellar` 身份执行 `SQLite VACUUM INTO` + `PRAGMA integrity_check` 热快照（不打断线上写入，不改 `-wal`/`-shm` 属主），仅拉回记忆库、`persona.md`、`images`、`inbox`、`sessions`、`notepad`、`safety-boundary.md` 与非密钥 `state/`（严格排除 `config.json`、令牌、Cookie 与 `memory-trash`），经 SHA-256 与本地 SQLite 完整性校验后更新 `data/backups/cloud-sync/latest/` 并滚动保留最新 14 份快照压缩包（`data/backups/cloud-sync/snapshots/`）。
- **接入家机隧道常驻守护**：`scripts/tunnel-keepalive.mjs` 启动 15 秒后及每 15 分钟自动执行一次云端增量检查与回传（单飞防重叠，异常绝不干扰隧道）；同步已脱敏推至 GitHub 可选分支 `feat/server-deploy`（`c3835ff`）。

### GitHub 开源仓库同步与可选服务器分支拆分（2026-12-06 16:06）
- **双分支干净拆离与发布**：将最新全栈更新脱敏同步至公开仓库 `stellar-lite-publish`（`https://github.com/lpfaxe/stellar-lite`）：
  - `main`（`8bc82bf`）：纯本地轻量内核（含统一收件箱、鱼缸小镇、256MB 图片夹、全栈安全加固、WS 看门狗自愈与 `heydamir/unslop` 手机端控制台），零必选外部依赖；改造 `service-ctl.mjs` 对 `./maint/sync.mjs` 为按需懒加载，剔除全部 `deploy/`、`scripts/maint/`、`scripts/tunnel*`（`32/32 passed`，隐私扫描 0 命中）。
  - `feat/server-deploy`（`dc559f8`）：从 `main` 切出的可选云服务器扩展分支，包含 Ubuntu `systemd` 部署脚本（`deploy/`）、SSH 反向隧道与 SHA-256 TOFU 指纹校验（`scripts/tunnel*`）、夜间远端记忆维护协同（`scripts/maint/`）与 Tailscale 私网远程控制台指南，全部个人 IP/路径/QQ 号均已替换为占位符（`32/32 passed` + `12/12 通过`，隐私扫描 0 命中）。

### 控制台 Unslop 视觉重构与手机端原生交互适配（2026-12-06 15:48）
- **遵循 `heydamir/unslop`（Damir Sokolovsky, CC BY 4.0）9 轮审计 + CJK 规范重构全套控制台视觉**：移除紫蓝渐变按钮/文字光晕、`✦` 闪烁图标与冗余装饰点，收敛为石墨暗色 / 暖石浅色中性色阶与单一亮色（`#3694e0` / `#0f6cbd`），统一 4px 间距网格、16px `stroke-width=1.5` 线框图标与中文原生字体栈（`lang="zh-Hans"`、`line-break: strict`、`line-height: 1.55`），总览页 24h 花费图升级为高峰时段单点高亮 + 时刻刻度（`console/public/icon.svg`、`console/public/login.css`、`console/public/style.css`、`console/auth.js`、`console/public/js/pages/overview.js`）。
- **手机端原生化布局与零溢出修复**：`console/public/index.html`、`console/public/js/app.js`、`console/public/js/theme.js` 新增 5 格底部安全区 Tab 栏（总览 / 收件箱含待复核角标 / 通道 / 记忆 / 更多）、上滑全功能抽屉、顶栏单行横滑状态条与 `meta[name="theme-color"]` 同步；手机端 4 格 KPI 自动排为 2×2，表单输入框设 `16px` 防止 iOS 自动缩放，`console/public/js/pages/media.js` 修复 `span 2` 导致的窄屏横向溢出。已同步云端 ECS 并重启上线，离线回归 `32/32 passed`。

### 方案 A（Tailscale 零公网暴露私网远程控制台 · 全链路完成，2026-12-06 15:35）
- **HTTPS 代理 Cookie `Secure` 加固**：`console/auth.js` 新增导出 `isSecureRequest(req)`，当 TLS 直连或回环反代携带 `X-Forwarded-Proto: https` 时，`createSessionCookie` 与 `handleLogout` 自动附带 `; Secure` 属性，纯 HTTP 回环访问保持兼容不变；`scripts/test-all.mjs` Test 32 新增对应断言（`32/32 passed`），已同步云端 ECS 并重启 `stellar-lite`。
- **云端 ECS 接入 Tailscale 并启用 `tailscale serve` + 私网可写白名单**：通过 `pkgs.tailscale.com` Ubuntu 22.04 官方 APT 仓库在 `<ecs-host>` 安装 `tailscale 1.106.4`（`--hostname=stellar-lite --accept-dns=false`），主机授权上线后启用 `tailscale serve --bg --http=80 http://127.0.0.1:3400`（`tailnet only`，仅监听 `tailscale0` 网卡、不开启 Funnel 公网暴露），并经主人确认将 Tailnet 网段前缀 `["100.", "fd7a:115c:a1e0:"]` 写入 `/var/lib/stellar-lite/state/remote-allow.json`。实测通过 `https://stellar-lite.example.ts.net` 登录、`GET /api/security`（`canWrite: true`）、`GET /api/status`（`wsConnected: true`）均正常，非 Tailnet 伪造 IP 保持只读拦截，控制台端口仍严格仅监听 `127.0.0.1:3400`。

### 全栈安全评估与漏洞加固（2026-12-06 14:55）
- **文件读取与图片夹边界加固**：`core/security/guards.js` 扩展 `FILE_READ_DENY_RE`（封禁 `bili-credentials.json`、`snowluma-webui.pass`、`secrets.json`、`maint-handoff.json`、`password`、`known_hosts*`、`*.ppk` 及 `__`/备份后缀副本），`assertPathInside` 新增祖先符号链接真实路径校验（防符号链接穿透与写入逃逸）；`core/media/image-store.js` 的 `saveFile` 收紧至仅允许 `[mediaDir, filesDir]`，`saveBuffer` 在配额检查后校验图片魔数（`bad_image`）；`core/town/api.js` 与 `core/town/bridge.js` 禁止 `town.bridge.pluginLib` 指向 `dataDir`（防上传文件被动态 `import()`）。
- **工具权限与记忆隔离补洞**：修复 `tools/memory/index.js` 中 `read_topic` 长期误读 `topic.owner_id`（实际在 `topic.topic.owner_id`）导致非主人会话可越权读取他人/主人私聊话题的真实漏洞，同时在非主人会话锁定 `oid` 为当前会话 `conversationKey` 并拦截 `profiles`；`tools/media/index.js`、`tools/town/index.js`、`tools/rss/index.js` 对非主人会话拦截敏感写/读动作，并对 `town` 全部写动作统一执行 `assertOutboundSafe` 出站保护；`tools/bili/subtitles.js` 下载字幕改走 `safeFetch` 防止 SSRF。
- **配置/日志脱敏与控制台健壮性**：`core/config.js` 支持多层嵌套密钥脱敏并纳入 `town.bridge.code` 保护；`core/logger.js` 补齐 `SESSDATA=`、`bili_jct=`、`fbo_` 脱敏；`tools/qq/snowluma-webui.js` 与 `console/routes/channels.js` 限制 `webuiUrl` 仅允许本机回环地址，修正 `allowAllWhenEmpty` 默认布尔判定；`console/auth.js` 统一按 UTF-8 字节等长执行 `timingSafeEqual`、容错畸形 Cookie 解码、校验 `X-Forwarded-For` 为合法 IP 并上限裁剪失败计数表；`console/server.mjs` 与 `console/http-util.js` 修复畸形 Host 异常及静态目录符号链接逃逸；`console/public/js/pages/{ops,town}.js` 补全 DOM `esc()` 转义。
- **SSH 指纹固定（TOFU）与部署/同步收口**：`scripts/maint/transport.mjs` 与 `scripts/tunnel.mjs` 强制启用 SHA-256 `hostVerifier`（首次 TOFU 写入 `data/state/ssh/known_hosts.json` 或校对 `ECS_SSH_FINGERPRINT` 防 MITM）；`scripts/maint/deploy-server.mjs` 严格校验 `appDir`/`dataDir` 合法 POSIX 路径防 cron 注入；`scripts/maint/sync.mjs` 上传维护包改写仅含运行所需字段的最小配置，不再携带本地全量密钥。新增 Test 32，离线回归 `32/32 passed`、维护交接 `12/12 通过`。
- **云端同步、临时敏感缓存清理与 WS 兜底重连真bug修复（2026-12-06 15:12）**：清理磁盘遗留的 `dist/`（含 `dist/secrets.json`）、`.tmp/` 与 7 个 `scripts/.tmp-*` 临时脚本（同步更新 `deploy/README.md`）；全量安全补丁覆盖云端 `/opt/stellar-lite` 并重启 `stellar-lite`；重启家机隧道激活 `known_hosts.json` 指纹固定，并在实机隧道重连中顺带定位并修复了 `triggers/qq-ws.js` `_scheduleReconnect()` 定时器触发后未置空 `this.reconnectTimer = null` 导致 `_ensureConnected()` 被永久跳过的问题（补入 Test 22），最终云端 `/api/status` 实测 `wsConnected:true / httpOnline:true / loggedIn:true`。

### 上线切云：ECS 主实例 + 家机反穿隧道 + WS 自愈（2026-12-06 13:05）
- **真机上线**：Lite 已在阿里云 ECS `<ecs-host>`（Ubuntu 22.04 / 2C2G，代码 `/opt/stellar-lite`、数据 `/var/lib/stellar-lite`）以 systemd 常驻；家机只保留 SSH 反向隧道，把本机 `3002/3003`（SnowLuma）暴露给云上。实测 `/api/status` → `wsConnected:true / httpOnline:true / loggedIn:true / selfId:<bot-qq> / nickname:Cetus`。
- **systemd 的真根因**：不是 unit 写法，而是 `ProtectSystem=strict` 下 `/var/lib/stellar-lite` 只读，写 `state/daily-plan.json.tmp` 报 `EROFS errno:-30`；补 `ReadWritePaths=/var/lib/stellar-lite` 后 `active`。
- **家机不再起第二实例**：Startup 里的 `StellarLite-Keepalive.vbs`（原指 `start-service.vbs` → 本机 index.js 守护）改为指 `scripts/start-tunnel.vbs` → 新增 `scripts/tunnel-keepalive.mjs`（隧道子进程退出 10 秒重启、`data/state/tunnel-keepalive.pid` 单实例、日志 `data/logs/tunnel.log`）。不换的话下次登录家机会和云上抢同一个 OneBot WS。
- **WS 静默失联自愈**：`triggers/qq-ws.js` 原来只在 `close` 事件里排重连，一旦只收到 `error`（隧道抖动时的 `non-101`）就永久停在 `connected=false`；现在心跳看门狗每 30 秒补一次 `_ensureConnected()`（连接中 45 秒内不打扰），并记录 `connectStartedAt`。
- **修掉一个时间炸弹测试**：`core/social-v2/chat-guard.js` 的 `status(key)` 用真实 `Date.now()` 过滤小时窗口，而 Test 18 用的是写死的 `2026-12-05 23:00`，跨过零点后 `hourCount` 必假红；改为 `status(key, now = Date.now())` 并在测试里传同一 `base`。
- **远端工具链**：`scripts/.tmp-remote.mjs` 的 `put/get` 成功后主动 `conn.end()`（原来不退出、挂到 20 分钟超时，表现为“小文件上传假失败/命令没执行”）；远端路径必须带 `MSYS_NO_PATHCONV=1`，否则 Git Bash 会把 `/root/x` 转成 `C:\Users\...`。新增 `deploy/README.md` 记清 `console-token`/`panel-token` 区别与验收命令。

### 部署资产：把 Lite 迁到阿里云 Ubuntu（QQ 留家）（2026-12-06 10:20）
- **新增 `deploy/` 7 个文件（不改任何现有代码）**：`ubuntu-setup.sh`（Node 22 + stellar 用户 + 2G swap + 时区）、`stellar-lite.service`（systemd 模板，`ProtectSystem=strict` / `UMask=0077` / `Restart=always`）、`enable-service.sh`（生成并启用单元、先删 `stop-service.flag`）、`patch-config.mjs`（清 Windows 路径、关 `town.bridge`、`console.host=127.0.0.1`，原子写 0600，只打印键名）、`pack-for-server.ps1`（robocopy 排除 node_modules/日志/备份/停止标记后打包）、`windows-tunnel.bat`（`ssh -R 3002/3003` 断线 10 秒重连）、`MIGRATE.md`（11 节执行手册，含验收与回滚）。
- **为什么不用 `service-ctl`**：`scripts/service-ctl.mjs:64` 非 win32 直接返回空、`:114-120` 走 PowerShell WMI，Linux 上不可用 → 换 systemd。
- **数据与代码分离**：靠 `STELLAR_LITE_HOME`（`core/paths.js` 的 `resolveDataDir()`）把数据放 `/var/lib/stellar-lite`，升级代码只替换 `/opt/stellar-lite`。
- **验证**：`bash -n` ×2、`node --check`、PowerShell `Parser::ParseFile`（0 错误）全过；**尚未在 Linux 实机执行**，见 `docs/changes/2026-12-06-server-migration-assets.md`。

### 全渠道统一收件箱机制 + 6 项实战优化 + 控制台「收件箱」页面（2026-12-05 23:11）
- **统一收件箱存储引擎（`core/inbox/store.js`）**：按天追加落盘 `data/inbox/YYYY-MM-DD.jsonl`（`_meta.json` 记归档游标），内置 6 项优化：① `dedupKey` 幂等去重与 Qzone 同帖点赞聚合；② 严格按 `audience`/`conversationKey` 做隐私隔离过滤；③ 启动时残留 `processing` 自动恢复为 `needs_review` 防断电重复发送；④ 0-Token 点赞预筛与站外消息攒批决策；⑤ `notify_now`/`notify_later`/`notified` 分级转告主人；⑥ 夜间汇总 B 站/Qzone/小镇经历投入 `memoryService`（跳过实时 QQ 原话防重）并支持保留期清理。
- **四端接入与快慢分轨**：`triggers/qq-ws.js`（入站记录，QQ 回复后 `AgentLoop` 自动结单 `done`）、`core/town/bridge.js`（不阻塞 23 秒快轨，答完回写 `done` 或异常标 `failed`+`notify_later`）、`triggers/scheduler.js`（B 站评论守望拆条入箱、新增 `pollQzoneWatch` 空间增量轮询、新增 `runInboxTriage` 以 `isOwner: false / trusted: false` 隔离防注入攒批处理及夜间 `archiveDayToMemory`）。
- **10 分钟快照与 10 网关不膨胀**：`core/brain/context-assembler.js` 动态尾部注入隐私隔离的 10 分钟跨端快照（不写进永久历史）；`tools/memory/index.js` / `tools/registry.js` / `tools/help.js` 在 `memory` 下新增 `inbox` / `inbox_ack` / `inbox_stats`（工具总数保持 10 个）。
- **控制台收件箱界面**：新增 `console/routes/inbox.js`（`/api/inbox`、`/api/inbox/{update,triage,poll-qzone,archive,config}`）、`/api/status` 返回 `inbox` 统计、侧栏新增「收件箱」页（`console/public/js/pages/inbox.js`）支持统计、筛选、10 分钟双视角快照预览、策略开关与一键批处理/归档；`scripts/test-all.mjs` 新增 Test 30–31，全量 `31/31 passed`。

### town look 补上 topic：缺省/别名/非法值都可行动（2026-12-05 21:40）
- **根因**：town 工具 schema 没有 `topic` 参数，`look` 空参数透传给小镇，拿回 "写成 {read:{topic}}" 的死胡同报错，Cetus 在 QQ 里连试 7 次仍查不到「玩的」。
- **修法**：`core/town/api.js` 增加 `lookOf()`（缺省 topic=我的；游戏/牌桌/玩→玩的，我/钱→我的，账单→流水，规则→镇规；非法值 → `bad_topic` + 可用列表，不打接口）；`tools/registry.js` 补 `topic/panel/limit/days/after/before/id/section/have/do/ref` 参数并写明 20 个合法 topic；`tools/help.js` 同步。
- **验证**：Test 29 新增，29/29 passed；活体 `look {topic:"玩的"}` 返回 83 处（含「零七牌屋」），`{topic:"打牌"}` 返回 `bad_topic` + hint。

### 小镇工具接真实接口 + 控制台小镇/图片夹 + 256MB 图片夹（2026-12-05 21:20）
- **根因**：`tools/town/index.js` 一直是本地假实现（读写 `data/state/town-state.json`），从未调用插件 `town-client`，所以"小镇内部功能"永远不可用。
- **新接口层**：新增 `core/town/api.js`（`createTownApi`）动态加载 `town.bridge.pluginLib` 的 `town-client.js`，统一 `{ok, code, error, hint}` 与 `data/logs/town-tool.jsonl` 记录；只读 15 个动作、写入 16 个动作，建模/室内/画廊明确返回 `not_supported` + 指路。
- **工具**：`tools/town/index.js` 全部改走 `townApi`；保留 `snapshot→status`、`recall→visits` 别名；`status` 带桥接状态。
- **图片夹**：新增 `core/media/image-store.js`（默认 **256MB**、单张 ≤20MB、只收图片扩展名、拒绝带路径文件名、配额超限抛 `images_quota`+hint、同名自动编号）；`tools/media` 新增 `image_list / image_save / image_delete`，`webimg_search(download=true)` 顺带存一份。
- **控制台**：新增 `/api/town/overview|call|log` 与 `/api/media/images|file|delete`；前端新增「鱼缸小镇」（状态、只读快捷调用、写入动作提交与花钱二次确认、最近调用）与「图片夹」（用量进度、缩略图、原图、删除）两页。
- **配置**：`data/config.json` 新增 `images.maxBytes=268435456`。
- **测试**：Test 27（小镇分派/日志/失败 hint）、Test 28（图片夹配额/同名/路径隔离/删除），全量 **28/28 passed**。
- **文档**：`docs/changes/2026-12-05-town-tools-real-api.md`、`docs/PITFALLS.md` #015/#016、备份 `data/backups/code-backup-20261205-2105-town-functions/ROLLBACK.md`。

### 接入鱼缸小镇（方案 A 桥接）：Cetus 亲自写小镇回合（2026-12-05 20:20）
- **桥接**：新增 `core/town/bridge.js`（`createTownBridge`）：长轮询 `turns(wait)` 取回合 → 复用插件 `buildTurnPrompt` 组装提示词 → `AgentLoop.run({toolsEnabled:false, maxRounds:1})` 用 Cetus 自己的口吻作答 → `toAnswer` 整理后 `client.answer` 回交；按 kind 分 sessionKey（`town:activity/game/visit/agency`），带指数退避与 `retryAfter` 处理。
- **不挂工具**：`core/brain/agent-loop.js` 新增 `toolsEnabled = true` 参数（默认 true，其它调用方零影响），小镇回合工具表替换为说明文字且 `tools=[]`，防止答题时顺手发 QQ。
- **配置与可观测**：`data/config.json` 新增 `town.bridge`（接入码、插件 lib 目录、`waitSeconds`、`answerWithinMs`、`sessionPrefix`）；`/api/status` 返回 `town` 状态（answered/skipped/invalid/late/failures/lastError）。
- **第一期范围**：只答 `activity`/`game`/`visit`/`agency`；`build`（建模）与 `jingyu`（鲸遇）记 `town.turn.skipped` 暂不答。
- **去重与追问（20:40 活体发现后补）**：`client.turns()` 会反复派发未提交的回合，桥接加 `seenTurns`（15 分钟 TTL、上限 200）记住已跳过/已放弃/已交付的 `turn_id`，重复派发不再调模型；`toAnswer` 返回 null 且剩余 >6 秒时用 `buildCorrection(turn)` 追问一次。小镇名改读 `status().town_name`（之前读 `name` 得空串）。
- **回归测试**：`scripts/test-all.mjs` 新增 Test 26（正常回传 / 跳过建模与鲸遇 / 无效回答不提交 / 轮询异常不崩），全量 **26/26 passed**。

### 控制台思考强度（Reasoning Effort）档位热切换与 LLM 透传（2026-12-05 19:26）
- **后端思考强度透传与标准化**：`core/brain/llm-client.js` 新增并导出 `normalizeReasoningEffort()`，支持 `none`（含 `off`/`disabled` 映射）、`low`、`medium`、`high`、`max` 与空串默认；`LlmClient.chat()` 仅在配置或单次入参非空时附带 `reasoning_effort`，兼容不支持该字段的第三方接口；`config.example.json` 新增 `"reasoningEffort": ""`。
- **修复 `askDream` 对象入参透传**：`core/app.js` 升级 `askDream` 以兼容 `core/memory/memory-worker.js` 传入的 `{ system, user, maxTokens, reasoningEffort }` 对象参数，打通记忆整理/侧写的单次低思考/关闭思考设定。
- **控制台多入口热切换**：`console/routes/overview.js`（`/api/status` 返回 `model.reasoningEffort`）、`console/routes/brain.js`（保存校验归一化）、顶栏 `console/public/js/app.js`（显示 `· 思考 <档位>`）、概览页 `console/public/js/pages/overview.js`（6 档快捷切换按钮）及大脑页 `console/public/js/pages/brain.js`（下拉选择）均已补齐，标注 DeepSeek 下 `medium` 会映射为 `high`、降档建议选 `low`；`scripts/test-all.mjs` 新增 Test 25，全量 `25/25 passed`。

### 外部审查全量加固：模型重试与可观测、回合落盘、权限收紧、队列/调度/控制台安全（2026-12-05 19:12）
- **模型重试与失败可见（REL-1 / REL-2）**：`LlmClient.chat()` 新增对 429/5xx/超时/网络异常的有限 2 次退避重试（含 `Retry-After` 上限 5s）与结构化错误（`model.upstream_failed`）；`AgentLoop.run()` 改为回合前及每轮工具后分段落盘，并在异常捕获时将 `last-turn-failure.json` 暴露给 `/api/status`、QQ 会话自动推 Outbox 兜底提示、控制台顶栏与概览页高亮红条告警。
- **权限收紧（SEC-1）**：`triggers/qq-ws.js` 与 `config.example.json` 将 `allowAllWhenEmpty` 默认值收紧为 `false`、`trusted` 收紧为 `isPrivateOwner`；`bili(dm / share_to_qq)` 与 `qq(contacts)` 升至 `owner` 权限。
- **WS 看门狗与健康暴露（OBS-1）**：`triggers/qq-ws.js` 新增 `qq.ws.close`/`qq.ws.error`/`qq.ws.stale` 日志、30s 周期 90s 心跳超时断连重连、退避抖动与 `stale`/`reconnects`/`lastCloseReason` 状态字段，接入控制台红点展示。
- **预算、队列与调度器稳健性（BUD-1 / EB-1 / OUT-1 / SCH-1）**：`UsageLedger` 按月轮转 `token-usage-YYYY-MM.jsonl`（兼容读取旧账本）并加 30s TTL 缓存，`AgentLoop` 循环内每轮复查预算；`EventBus` 改为按 key 有界 FIFO 队列（默认上限 20、排空释放 key、失败写入 `failures.jsonl`）；`OutboxQueue` 超 100 条保留最新并记录 `outbox.dropped`，超重试上限写入 `outbox-dead.jsonl`；`LiteScheduler` 新增 `ticking` 单飞锁、失败日志告警及成功后再置位 `lastDreamDay`/`pendingDream`。
- **可选依赖与控制台 P3（DEP-1 / CON-1 / CON-2）**：本地落地 `npm install` 安装 `@resvg/resvg-js`、`js-yaml`、`pdfjs-dist`（并增强 `doc-extract.js` 缺包提示与启动自检）；`console/auth.js` 导出边界安全的 `matchIpPrefix()`；`console/http-util.js` 静态流补全 `open`/`error` 安全处理；`scripts/test-all.mjs` 新增 Test 20–24，全量测试 `24/24 passed`。

### Cetus 全功能实测与 6 项故障修复（2026-12-05 18:34）
- **B 站未登录只读链路与 `focus` 修复**（`tools/bili/api.js`、`tools/bili/subtitles.js`、`tools/bili/index.js`）：新增 `/x/frontend/finger/spi` 游客 `buvid3/buvid4` 缓存与 `mergeBiliCookie()` / `ensureBiliCookie()`；允许 `getWbiKeys()` 放行 `nav` 的 `code: -101` 并提取 `wbi_img`；新增 `fetchBiliView()` 切换至 `/x/web-interface/wbi/view` 绕过 `view` 接口 HTTP 412；修复 `bili.focus` 调用 `parseSearchItem()` 与 `selectFocusPicks(..., { n, perTopic })` 的参数契约错误。
- **绘图渲染、以词找图与抖音文本入参修复**（`tools/media/diagram/render.js`、`tools/media/diagram/function-plot.js`、`tools/media/index.js`）：`loadResvg()` fallback 优先尝试 `@resvg/resvg-js/index.js`；`plotFunction()` 支持顶层/函数项简写 `expr`；新增 `extractBingImageUrls()`（300KB 上限 + `murl&quot;` 解码 + 过滤 Bing 静态图标）；`douyin_read` 兼容 `args.text` 分享文案。
- **回归测试（Test 19）**：`scripts/test-all.mjs` 新增第 19 项回归用例，全量测试 `19/19 passed`。

### 控制台高权限全栈增强 + Windows 系统进程托管与 `#010` 根治（2026-12-05 17:30）
- **控制台 6 大页面高权限管理闭环**：
  - 总览/运维/访问：新增服务托管状态与在线重启/重载/开机自启开关（`/api/ops/service`、`/api/ops/service/{restart,reload,autostart}`）、`raw-config` 只读预览与受控写回（`/api/ops/raw-config`）、快照一键恢复前自动预备灾备快照（`/api/backups/restore`）、当前访问来源加白与会话吊销（`/api/remote-allow/add-current`、`/api/sessions/revoke`、`console/auth.js`）。
  - 大脑/通道/记忆：新增角色列表与在线切换（`/api/brain/characters`、`/api/brain/characters/switch`）、会话状态查询与受控工具直调（`/api/brain/session`、`/api/brain/tool-exec`）、QQ 手动发送/会话模式/联系人删除/表情管理（`/api/qq/send-manual`、`/api/qq/session-mode`、`/api/qq/contacts/delete`、`/api/qq/stickers*`）、Qzone 实态/删帖/点赞（`/api/qzone/live|delete|react`）、媒体覆盖与文本读取（`/api/media/files` `overwrite`、`/api/media/files/read`）、记忆话题改名/摘要页/场景/遗忘等级/画像编辑（`/api/memory/{topics/title,pages,scenes,scenes/forget,profiles}`），同步升级 6 个前端页面。
- **Windows 系统进程托管（脱离 AI 后台任务）**：通过 `scripts/keepalive-watchdog.mjs`（支持 exit code 75 优雅重启与崩溃退避）、`scripts/service-ctl.mjs`（WMI `Win32_Process.Create` 隐式拉起）、`start-service.vbs` 与 Windows 启动目录 `StellarLite-Keepalive.vbs`（UTF-16LE BOM）实现 OS 级守护与开机自启，彻底清除 AI 后台常驻任务。
- **根治 `#010` `stop-service.flag` 重启竞态**：发现 Windows + Node `v24.12.0` 对含中文路径单文件调用 `fs.rmSync(..., { force: true })` 会静默失效；改用 `fs.unlinkSync()` 封装 `removeFileSync()`，并在 `keepalive-watchdog.mjs` 新增 `shouldStopByFlag(flagContent, startedAt)` 时间戳比对与 Test 16 回归断言，单次 `service-ctl restart` 一次成功。

### 聊天限制：AI 账号互呛止损（2026-12-05 17:00）
- **按会话聊天限制**：新增 `core/social-v2/chat-guard.js`（`normalizeChatGuard` / `evaluateChatGuard` 纯函数 + `class ChatGuard`），主人豁免、普通会话 40 次/时与 200 次/天、`qq.chatGuard.botPeers` 内的 AI 账号 3 次/时且最小间隔 120 秒；被拦返回 `{allowed:false,code,error,hint}`，消息保留未读、不烧回合。
- **触发入口接入**：`triggers/qq-ws.js` 在 `ingestEvent` 入队前判定并把结果放进 `lastChatGuardBlock`（`status()` 可读）；计数改由 `_enqueueGuarded` 在真正入队时 +1（4 处入队点），避免防抖阶段重复计数。
- **配置**：`data/config.json` 的 `qq.chatGuard` 登记 `botPeers:["8888000104"]`（原版 Stellar 的 Vela）。新增 AI 好友需同步登记。
- **测试**：`scripts/test-all.mjs` 新增 Test 18（AI 3 次/时、120s 间隔、主人豁免、日上限、类计数与 `status`），全量 `18/18 passed`。
- **失败路径**：`chat_guard.bot_hour_limit / bot_min_gap / hour_limit / day_limit` 四类 `code` + 非空 `error` + `hint`；日志 `qq.chat_guard.blocked` 带 key/user/计数。

### QQ 通讯录一键同步与私聊白名单可视化（2026-12-05 16:20）
- **一键同步通讯录**：新增 `tools/qq/contacts.js`（好友标准化/去重/合并纯函数）与 `OneBotClient.getFriendList()`；控制台 `POST /api/qq/contacts/sync` 拉取 `get_friend_list` 合并写入 `data/state/contacts.json`（保留手填 `relation/allowPrivate`，不删除现有联系人）。
- **白名单开关**：`GET /api/qq/summary` 新增 `whitelist`；`POST /api/qq/contacts/whitelist` 直接增删 `config.qq.allowPrivates`（立即生效，主人在 `triggers/qq-ws.js` 始终放行），主人号返回 400 `whitelist.owner_locked`；同步失败返回 502 `onebot.friend_list_failed`，均带可行动 `hint`。
- **控制台 UI**：通讯录卡片加「一键同步通讯录」，每个联系人一行「白名单 · 开/关」，主人行显示「主人 · 始终放行」；失败以 red toast 显示后端 `message`。
- **测试**：`scripts/test-all.mjs` 新增 Test 17，覆盖合并保真、开关幂等、路由成功、主人锁定与 OneBot 失败透传；全量 `17/17 passed`。

### 行为策略与记忆模块重构
- **解除任务类要求与每日说说限制、落实被动按需原则**：关闭一切定时主动任务（B站生物钟巡航、自动每日三连、评论区守望轮询、RSS 自动拉取推送、QQ 随机插话概率归零）；取消 QQ 空间 `dailyLimit`（设为 `0` 即不限）与每周说说下限及 B 站每日单次三连硬限制；在 `tools/qzone/index.js`、`tools/bili/index.js`、`triggers/scheduler.js`、`data/safety-boundary.md`、`data/characters/cetus/persona.md` 与控制台概览全链路强制「仅主人明确要求时执行外发/社交写动作」。
- **Cetus 独立记忆库与原版 Schema v7 记忆模块落实**：切换 `characterId` 至 `cetus`，启用独立干净的 `data/characters/cetus/memory/memory.db`；重构 `core/memory/service.js`、`tools/memory/index.js` 与控制台记忆工作区（`console/routes/memory.js`、`console/public/js/pages/memory.js`），完整打通五记忆区、主体记忆页 `memory_page`、情景与模式层 `memory_scene`（含遗忘阶梯、高亮原话与检索台账）、人物侧写 `profile`、结构化事实三级隐私隔离、做梦/复核/侧写后台整理，并修复 `appendMessage`/`appendSelf` 传参类型错配与唤醒回忆分词检索问题。

### 文档与工程规范
- 新增 AI 协作总规约 [`AGENTS.md`](AGENTS.md) 与七步标准作业流水线 [`docs/WORKFLOW.md`](docs/WORKFLOW.md)，参考原版 Stellar 工作流要求，规定「改前备份 → 对齐快照与踩坑 → 拆步标层 → 施工校验 → 验收活体 → 落盘三件套记录 → 六步回复说明」。
- 建立 [`docs/HANDOFF.md`](docs/HANDOFF.md) 交接快照、[`docs/PITFALLS.md`](docs/PITFALLS.md) 踩坑台账（收录 `#001`–`#007` 已验证边界与怪癖）、[`docs/changes/_TEMPLATE.md`](docs/changes/_TEMPLATE.md) 改动模板及首份范例记录。
- 更新 [`README.md`](README.md) 增加 AI 协作入口指引。

---

## [0.4.0] - 2026-12-05

### 新增与修复
- **Qzone 真实动作与空空间兼容**：重写 `tools/qzone/index.js` 对接真实 SnowLuma OneBot 动作（`get_qzone_profile`、`get_qzone_msg_list`、`get_qzone_feeds`、`get_qzone_public_feeds`、`send_qzone_msg`、`delete_qzone_msg`、`like_qzone`、`unlike_qzone`、`comment_qzone`），透传失败原因而非假装成功；针对零说说账号返回的 `"msglist":null` 异常结构兼容归一化为空列表。
- **万能文档解析与 QQ 文件附件**：新增纯 Node 提取器 `tools/media/doc-extract.js`（复用 `node:zlib` 与 `pdfjs-dist` 兜底，无新增外部依赖），接入 `media.doc_read` / `media.pdf_read` 与 `qq.read_file`；`triggers/qq-ws.js` 与 `core/social-v2/store.js` 补全 `file` 段解析与持久化并纳入媒体防抖。
- **QQ 一步收图与通道能力补全**：`tools/qq/index.js` 新增一步 `sticker_collect(messageId)`、`sticker_image`、`send_image`、`list_groups`（仅限主人私聊）、`status`，`snapshot`/`unread` 输出附件元信息。
- **B 站能力补全**：`tools/bili/index.js` 补齐 `fav`、实时 `dynamic_list`、`dm` 与 `danmaku`。
- **防工具死循环**：`core/brain/agent-loop.js` 增加 `qqReplied` 追踪并在 `round === roundsCap - 2` 注入强制回复提醒。
- **Cetus 7:3 交错回复节奏**：更新 `data/characters/deepseek/persona.md` 与 `core/brain/context-assembler.js`，破除固定双气泡模式，倡导约 7 成单条 + 3 成两条的自然真人 QQ 聊天口吻。
- **测试扩展**：`scripts/test-all.mjs` 新增测试 12，全量 `12/12 passed`。

---

## [0.3.0] - 2026-12-05

### 新增与修复
- 接入 Cetus 专属账号（QQ `<bot-qq>`，SnowLuma 隔离端口 `3002/3003`）与 `deepseek-flash` 模型；启用 `allowAllWhenEmpty: false` 仅主人私聊白名单隔离。
- 控制台新增 QQ 扫码登录与实时连接状态展示（`/api/qq/login/status`、扫码与状态刷新）。
- 修复开启系统代理 TUN 模式时的 Fake-IP（`198.18.0.0/15`）SSRF 误拦截（`core/security/safe-fetch.js`）；补全 `tools/web/index.js` 多引擎搜索降级链（`AnySearch -> DeepSeek Search -> Bing RSS -> Bing HTML`）。
- 修复 QQ 图片 `rkey` 过期兜底、私聊去冗余引用、媒体入站 `5500ms` 防抖与闭环门控 `gate.blocked` 字段对齐；重构 Cetus 高冷知性真人感人设。

---

## [0.2.0] - 2026-12-05

### 变更
- 精简整合工具面为 10 个静态网关工具（`tool_help`、`qq`、`bili`、`qzone`、`memory`、`notepad`、`media`、`web`、`town`、`rss`），降低上下文与工具 schema Token 开销。
- 完善记忆检索、工具输出历史折叠与控制台可视化概览。

---

## [0.1.0] - 2026-12-04

### 初始搭建
- 构建单进程轻量架构 Stellar Lite（`127.0.0.1:3400`）：四件套静态前缀（KV-Cache 友好）、纯 Node `AgentLoop`、SQLite 记忆库、二代 QQ 仿真触发器与独立零构建控制台。
- 新增 `scripts/import-from-stellar.mjs` 支持从原版 Stellar 只读导入角色卡与记忆库副本。
