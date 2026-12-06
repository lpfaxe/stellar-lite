const HELP_TOPICS = {
  qq: `【QQ 工具（tool: qq）】
常用动作 action：
- send: 发送 QQ 消息（参数 key, token, messages: string|string[], replyToMessageId?, atUserId?, stickerId?, throughSeq?, close?）。7成回复用1条（messages:["一句"]），3成在有转折/补充时用2条，自然交错；私聊回最新一句不传 replyToMessageId。
- reply_and_finish: 回最后一句并同时自然结束本段对话（参数 key, token, messages, summary?, nextOpening?），比先 send 再 close 省一轮上下文。
- snapshot / unread / detail / images / read_file / active_members: 补查未读/消息详情/看图（images 传 messageId）/读群或私聊文件附件（read_file 支持 xlsx/docx/pptx/pdf/csv/txt）/活跃成员。
- wait: 二代仿真等待/观察（参数 key, token, purpose="reply"|"messages", timeoutMs?, quietMs?）。决定潜水前（非明确告别）先等 300000ms 沉睡观察。
- mark_read / close / wake_config: 提交已读水位 throughSeq、自然收尾或修改唤醒配置（config: {mode, infinite, triggers}）。
- poke / forward / send_image / list_groups / status: 拍一拍、拆合并转发、发送本地媒体图（filePath）、主人查群列表、查登录态。
- stickers_list / sticker_image / sticker_send / sticker_collect: 查收藏表情、先看某张表情长啥样、发送表情（stickerId="#01"）或直接用 messageId 一步收藏对方发的图/表情。
- slang_query / slang_submit / contacts / ask_owner / todo: 黑话、通讯录、替人问主人、待办提醒（actionMode="list"|"add"|"done"）。`,

  bili: `【B站工具（tool: bili，无 shell 直连）】
说明：已关闭一切主动巡航与任务要求，仅在主人明确要求时才调用写动作，不主动发评论/动态/私信/三连。
只读动作 action：
- status: 今日进度/本周观看额度/冷却/日记末尾汇总。
- feed / focus: 选题器与前沿选题（n? / refresh?）。
- debrief / subtitles / find: 看懂一条视频（简介+字幕摘要+热评，传 withCover:true 可直接看封面图；subtitles/find 按关键词或时间戳查字幕段落，参数 bvid, query?, atSec?）。
- search / comments / comment_digest / likes / watch_history / my / quota / fish_guard / diary / report / link。
写动作 action（仅主人明确要求时可执行，需传 go: true）：
- score: 给视频记分（bvid, score: 0..20）。
- comment_post / comment_del: 发评论或删自己评论（bvid/oid, message, root?, parent?, go）。
- dynamic_post / dynamic_edit / dynamic_list / daily_dynamic / share_dynamic: 动态操作（kind, text, bvid?, image?, go）。
- share_to_qq: 分享 B站视频卡片到 QQ（bvid, key?, people?, note?, go），仅主人/白名单允许。
- fav / triple / dm / danmaku: 收藏、三连（不限每日次数）、私信、直播弹幕（传 go: true 才真实发送）。`,

  qzone: `【QQ 空间工具（tool: qzone）】
说明：无每日说说条数或每周发帖任务限制；严禁主动发说说、点赞或评论，仅在主人明确要求时执行写操作。
动作 action：
- profile / list / feeds / public_feeds / detail / card: 查看空间资料、说说列表（scope="mine"|"owner"|"person"|"friends", uin?, num?）、好友动态、空友爱看流或说说详情（tid, withImages?）。
- post / delete: 发说说或删说说（text, image?, right: 1|4|16|64|128, targets?, go?）。仅可引用 data/media/ 或授权媒体目录内图片。
- react: 点赞、取消赞或评论说说（tid, type="like"|"unlike"|"comment", text?, uin?, cid?, cuin?, time?, go?）。`,

  memory: `【记忆库工具（tool: memory，Schema v7）】
动作 action：
- regions: 查看五记忆区（QQ聊天 / 好友爱看 / B站 / 小镇 / 未归类）实时统计。
- catalog: 查看记忆分区、主体页与话题目录（支持 regionId?, subjectId?, ownerId?, days?, limit?）。
- search: 全文/关键词检索（q, scope="current"|"all"|"owner", limit?），同步命中话题、重要事实、记忆页与情景。
- read_topic / promote_topic: 读取历史话题摘要或原文（topicId, full?）；promote_topic 将重要话题标为永久保留（仅主人会话）。
- pages / read_page / save_page: 列出、读取（pageId）或更新主体记忆页（title, body, ownerId?, subjectId?, links?, sources?, privacy?，写操作仅主人会话）。
- scenes / read_scene / save_scene: 列出、读取（sceneId，含高亮原话与关联边）或保存情景/模式记忆（写操作仅主人会话）。
- facts_list / fact_save / fact_delete: 查/记/删重要事实（kind, label, text, privacy="normal"|"private"|"secret"）。
- profiles / profile_save / zone_notes: 查/写人物侧写或见闻区笔记（zone="bili"|"qzone"）。
- inbox / inbox_ack / inbox_stats: 读取当日/指定日全端收件箱（date?, source?, status?, windowMinutes?, limit?），批处理或主人可调用 inbox_ack(id, status="done"|"skipped", notifyOwner?, note?) 结单（群聊自动屏蔽主人私密条目）。`,

  notepad: `【主人记事本（tool: notepad，仅主人私聊可用）】
动作 action：
- list / search / read / save / update / delete。专记长模板/流程/设定，不常驻上下文，主人提起时再查。`,

  media: `【媒体、文档与文件柜（tool: media）】
动作 action：
- files_list / files_read / files_save: 读写主人文件柜（自动禁止读取 index.jsonl 与密钥文件）。
- diagram_function / diagram_curve / diagram_mindmap: 本地精准绘制函数图/极坐标曲线/思维导图 PNG。
- doc_read / pdf_read: 读取本地文件柜/媒体目录内 xlsx/docx/pptx/pdf/csv/txt 等文档正文（path 或 name）。
- webimg_search / webimg_list: 搜索或列出网页配图资源。
- douyin_read / vlog_status: 解析抖音公开分享文本（域名白名单+SSRF校验）或查看 vlog 队列状态。`,

  web: `【安全网页工具（tool: web）】
动作 action：
- search: 网页关键词搜索（query, limit?）。
- fetch: 抓取公网 http(s) 页面正文（url, maxChars?），强制校验 DNS 公网 IP 与重定向跳数，严禁访问内网地址。`,

  town: `【鱼缸小镇工具（tool: town，需在设置开启）】
走真实小镇接口（插件 town-client），不是本地假数据。未启用时返回关闭提示。
只读：
- status（含 bridge 桥接状态）/ bonds / lobby / record / receipts / social / week / room / album / events / visits（别名 recall）/ visit_lines / jingyu / look / isle_static。
- look 必须带 topic（不带按「我的」），可用：我的 / 地 / 楼 / 铺位 / 店 / 订单 / 缺的 / 统计 / 镇规 / 怎么做 / 我的店 / 价 / 地图 / 样子 / 田 / 镇民 / 住宿 / 玩的 / 估价 / 流水。
  找玩的、牌桌、游戏店用 topic="玩的"；问动作怎么写用 topic="怎么做" + verb；查某条地/店/楼用 spot 或 near；账目用 topic="我的" + more={"panel":"流水"}。
会花钱/改状态（受预算闸与确认约束）：
- act（world 或 {do,...}）/ play / visit / goto / signup_cancel / photo / song / social_do / jingyu_do / phone_send / agency / bless / consent / card / photo_rate / look_update。
不支持：build / interior / gallery（要主人一句话和本地建模，用主聊天里的 fishbowl_* 工具，不在这里展开）。
返回统一 {ok, ...}；失败带 code / error / hint，照 hint 处理，不要反复重试。`,

  media_image: `【图片夹（tool: media 的 image_* 动作）】
她有一个自己的图片夹（data/characters/<id>/images），默认上限 256MB，控制台「图片夹」页可预览、删除、看用量。
- image_list: 看目录、已用字节、上限与文件列表。
- image_save: 存图，给 url / base64 / path 之一；单张 ≤20MB；满了返回 code=images_quota 与 hint。
- image_delete: 按 name 删。
- webimg_search(download=true) 会把搜到的图顺带存进图片夹（满了只留 webimg 缓存）。`,

  rss: `【RSS 订阅聚合工具（tool: rss，0 token 抓取 + 按需整理）】
动作 action：
- list_feeds: 查看已订阅源与最近缓存文章列表。
- add_feed / remove_feed: 添加或移除 RSS/Atom 订阅（参数 url, name?, category? / id?）。
- fetch / digest: 立即抓取未读更新并按 GUID 自动去重（强制经 safeFetch 公网校验）。`,
};

export function helpTopicsOverview() {
  return Object.keys(HELP_TOPICS).join(' / ');
}

export function getHelpText(topic = '') {
  const key = String(topic || '').trim().toLowerCase();
  if (!key || key === 'list' || key === 'all') {
    return [
      '可用工具说明书专题（按需传入 topic 查询详细参数与边界）：',
      ...Object.keys(HELP_TOPICS).map((k) => `- ${k}: ${HELP_TOPICS[k].split('\n')[0]}`),
      '',
      '示例：tool_help(topic="qq") 或 tool_help(topic="bili")',
    ].join('\n');
  }
  if (HELP_TOPICS[key]) return HELP_TOPICS[key];
  return `未找到专题「${key}」。可选专题：${helpTopicsOverview()}`;
}
