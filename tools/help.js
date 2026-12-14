const HELP_TOPICS = {
  tool_use: `【全量扩展工具调用器（tool: tool_use，工具数不设上限）】
用法：当某个扩展工具未固定在「常用工具列」时，先用 tool_help(topic="<工具名>") 查动作与参数，再调：
tool_use({ "tool": "<工具名>", "action": "<动作名>", "params": { ... } })
示例：
- 发 QQ 空间说说：tool_use({ "tool": "qzone", "action": "post", "params": { "text": "今日份散步", "right": 4, "go": false } })
  （或直接通过 QQ 大类转调：qq({ "action": "qzone_post", "text": "今日份散步", "right": 4, "go": false })）
- 查主人记事本：tool_use({ "tool": "notepad", "action": "list", "params": {} })
- 记/读 Cetus 自己的笔记：notes({ "action": "save", "title": "...", "text": "..." }) / notes({ "action": "list" })
- 抓 RSS 新条：tool_use({ "tool": "rss", "action": "fetch", "params": {} })`,

  qq: `【QQ 工具大类（含聊天/媒体 qq + 空间说说 qzone）】
一、QQ 聊天与媒体（qq）：
- send: 发送 QQ 消息（参数 key, token, messages: string|string[], replyToMessageId?, atUserId?, stickerId?, throughSeq?, close?）。7成回复用1条（messages:["一句"]），3成在有转折/补充时用2条，自然交错；私聊回最新一句不传 replyToMessageId。主人会话中也可传 key="group:<群号>" 或 key="private:<QQ号>" 跨会话主动发消息（跨会话时传当前主人会话令牌或省略 token 即可；reply_and_finish 仅用于结束当前会话）。
- reply_and_finish: 回最后一句并同时自然结束本段对话（参数 key, token, messages, summary?, nextOpening?），比先 send 再 close 省一轮上下文。
- snapshot / unread / detail / images / read_file / transcribe_audio / active_members: 补查未读/消息详情/看图（images 传 messageId）/读群或私聊文件附件（read_file 支持 doc/docx/wps/xlsx/xls/pptx/ppt/pdf/csv/txt，长文档返回 spillId 可续读，音频自动转写）/听语音或音频文件（transcribe_audio 传 messageId，禁止把内部路径发给对方）/活跃成员。
- wait: 二代仿真等待/观察（参数 key, token, purpose="reply"|"messages", timeoutMs?, quietMs?）。决定潜水前（非明确告别）先等 300000ms 沉睡观察。
- mark_read / close / wake_config: 提交已读水位 throughSeq、自然收尾或修改唤醒配置（config: {mode, infinite, triggers}）。
- poke / forward / send_image / list_groups / status: 拍一拍、拆合并转发、发图（filePath=本地图片；url=http(s) 图片地址；也支持 base64:// 与 data:image/...;base64,...）、主人查群列表、查登录态。
- send_file: 把 office 的受管产物以文件发到主人本人私聊（只传 artifactId, version?；目标 key 必须是 private:<主人QQ>；自主任务可省略 key，仍只能解析到主人本人私聊）。不能传 filePath/path/url/内容，不能发其他联系人或群。只有 OneBot 回执 file_id 才算确认送达；结果未知会停在待核对，不会自动重发。
- now: 只读时钟（北京时间）。不确定「现在几点 / 今天星期几 / 昨天是几号」时直接问它，别心算；返回 local/date/time/weekday/yesterday/dayBeforeYesterday 与现成的 line。
- stickers_list / sticker_image / sticker_send / sticker_collect: 查收藏表情、先看某张表情长啥样、发送表情（stickerId="#01"）或直接用 messageId 一步收藏对方发的图/表情。
- slang_query / slang_submit / contacts / ask_owner / todo: 黑话、通讯录、替人问主人（ask / list / answer）、待办提醒（actionMode="list"|"add"|"done"|"cancel"，支持 dueAt 如「明天 09:00」「30分钟后」及 target）。
- share_card: 发一张 QQ 卡片（SnowLuma share 段 → com.tencent.structmsg 新闻卡）：share={title,url,content,image}。对端 QQ 版本太旧时可能显示「无法展示内容」，失败时调用方应退回纯文本。
二、QQ 空间说说（归属 QQ 工具大类 · qzone）：
- 可直接调 qq(action="qzone_profile" | "qzone_list" | "qzone_card" | "qzone_post" | "qzone_delete" | "qzone_react", ...) 或 tool_use(tool="qzone", action=..., params=...)，详细规则见 tool_help(topic="qzone")。`,

  bili: `【B站工具（tool: bili，无 shell 直连）】
说明：已关闭一切主动巡航与任务要求，仅在主人明确要求时才调用写动作，不主动发评论/动态/私信/三连。
只读动作 action：
- status: 今日进度/本周观看额度/冷却/日记末尾汇总。
- feed / focus: 选题器与前沿选题（n? / refresh?）。
- debrief / subtitles / find / video_index / video_query: 看懂一条视频（简介+字幕摘要+热评，传 withCover:true 可直接看封面图；subtitles 同步落盘 .srt；find 按关键词或时间戳查字幕段落；video_index 为单条视频建立字幕+故事板画面索引，video_query(bvid, query?, atSec?, mode="auto"|"text"|"visual") 可连续追问并附带故事板画面）。
- search / comments / comment_digest / likes / watch_history / my / quota / fish_guard / diary / report / link。
- today: 今天刷过的视频（标题 + 封面本地路径 + 是否点赞/评论）；封面可直接 qq(action="send_image", filePath=coverFile) 发出去或给说说配图，跨天自动清空。看完记得 memory(action="zone_save", zone="bili", text="…") 记一句见闻。
写动作 action（仅主人明确要求时可执行，需传 go: true）：
- score: 给视频记分（bvid, score: 0..20）。
- comment_post / comment_del: 发评论或删自己评论（bvid/oid, message, root?, parent?, go）。
- dynamic_post / dynamic_edit / dynamic_list / daily_dynamic / share_dynamic: 动态操作（kind, text, bvid?, image?, go）。
- share_to_qq（默认发小程序卡片 + 补一条可点链接；card:false 只发文本）: 分享 B站视频到 QQ（bvid, key?, people?, note?, card?, go）。卡片用 SnowLuma get_mini_app_ark 生成，和 Vela 同一条路。
- fav / triple / dm / danmaku: 收藏、三连（不限每日次数）、私信、直播弹幕（传 go: true 才真实发送）。`,

  qzone: `【QQ 空间工具（tool: qzone）】
说明：「好友爱看」= QQ 空间的**公开推荐动态流**，用 qzone(action="public_feeds", num=10)（或 qq(action="qzone_public_feeds")）读，返回正文/图片/点赞数/评论数，可配合 react 点赞评论；好友主页的说说用 qzone(action="feeds") 或 list scope="friends"。QQ 空间里那个独立的**视频流 tab 没有接口**，别承诺能刷视频。
说明：无每日说说条数或每周发帖任务限制；你可以自主逛好友空间、点赞、评论和发说说（写操作传 go: true），但别刷屏、别对同一条重复操作，对外文字受隐私闸保护。
动作 action：
- profile / list / feeds / public_feeds: 查看空间资料或说说列表。list scope="friends" 逐个好友主页聚合（含正文、图片、点赞/评论数，自动跳过虚拟设备）；scope="person" 必须带 uin 读指定好友；scope="mine"|"owner" 读自己/主人空间。feeds 同为好友动态聚合。
- detail / card: 读单条说说的正文、全部图片、评论文字、评论图片与楼中楼回复（card 可传 url 或 tid；默认带图，withImages:false 关闭）。
- post / delete: 发说说或删说说（text, image 或 images[] 最多 9 张, right: 1|4|16|64|128, targets?, go?）。图片限 data/media/ 或授权媒体目录，发布时转 base64 直传，不依赖本机文件路径。
- react: 点赞/取消赞/评论（tid, type="like"|"unlike"|"comment", text?, uin?, image 或 images[]?, cid?, cuin?, time?, go?）。未传 uin 时自动解析说说作者，评论图片同样走 base64；楼中楼回复只支持文字。`,

  memory: `【记忆库工具（tool: memory，Schema v7）】
动作 action：
- regions: 查看五记忆区（QQ聊天 / 好友爱看 / B站 / 小镇 / 未归类）实时统计。
- catalog: 查看记忆分区、主体页与话题目录（支持 regionId?, subjectId?, ownerId?, days?, limit?）。
- search: 全文/关键词检索（q, scope="current"|"all"|"owner", limit?），同步命中话题、重要事实、记忆页与情景。
- read_topic / promote_topic: 读取历史话题摘要或原文（topicId, full?）；promote_topic 将重要话题标为永久保留（仅主人会话）。
- pages / read_page / save_page: 列出、读取（pageId）或更新主体记忆页（title, body, ownerId?, subjectId?, links?, sources?, privacy?，写操作仅主人会话）。
- scenes / read_scene / save_scene: 列出、读取（sceneId，含高亮原话与关联边）或保存情景/模式记忆（写操作仅主人会话）。
- facts_list / fact_save / fact_delete: 查/记/删重要事实（kind, label, text, privacy="normal"|"private"|"secret"）。
- profiles / profile_save: 查/写人物侧写。
- zone_save / zone_notes: 写/读见闻区（zone="bili" 看片见闻、"qzone" 好友爱看见闻）；被问「今天 B站看了什么 / 好友空间有什么」先 zone_notes 查，别拿聊天记忆凑。
- inbox / inbox_ack / inbox_stats: 读取当日/指定日全端收件箱（date?, source?, status?, windowMinutes?, limit?），批处理或主人可调用 inbox_ack(id, status="done"|"skipped", notifyOwner?, note?) 结单（群聊自动屏蔽主人私密条目）。`,

  notepad: `【主人记事本（tool: notepad，仅主人私聊可用）】
动作 action：
- list / search / read / save / update / delete。专记长模板/流程/设定，不常驻上下文，主人提起时再查。`,

  notes: `【Cetus 私人笔记（tool: notes）】
这是你自己的笔记，不是主人记事本；用来记想法、资料、待办和想留到以后看的东西。标题自拟，数量不限，总量上限 256MB。
动作 action：
- list / stats: 看目录或总量。
- read: 读取正文（id, offset?, maxChars?）；长笔记可分段读。
- search: 按标题/正文关键词搜索（query, limit?）。
- save: 新建（title?, text）；标题不填会自动按时间生成。
- update: 修改（id, title?, text?）。
- delete: 删除（id）。`,

  office: `【办公产物（tool: office，经 tool_use 按需调用）】
不是常用工具列成员；只生成受管目录中的真实办公文件，不接受磁盘路径。第一次用先 tool_help(topic="office") / office(action="templates") 看模板。
动作 action：
- templates: 查看模板、版本与安全约束。
- create: 按模板生成产物并自动分配 artifactId，返回版本号、下载地址与校验声明；可选 basedOnArtifactId 另存为新版本（旧版保持只读）。
- list / get: 列出受管产物或查看某个版本/投递记录（artifactId）。
全部模板 templateVersion=1；字段以 office(action="templates") 为准：
- Excel — comparison_matrix：真实 .xlsx，三张工作表「对比矩阵」「统计概览」「说明与来源」。spec：template、title、columns:[{key,label,width?,wrap?}]、rows:[{key:value}]（值限字符串/数字/布尔/null），可选 summary、notes、sources、outputName（.xlsx）。例：tool_use({tool:"office",action:"create",params:{spec:{template:"comparison_matrix",title:"DSH 插件调研对比",columns:[{key:"name",label:"名称"},{key:"pros",label:"优点"},{key:"risks",label:"限制与风险"}],rows:[{name:"…",pros:"…",risks:"…"}],summary:["一句话结论"],sources:["来源：https://…"],outputName:"DSH插件调研.xlsx"}}})。
- Word — report 调研报告 / minutes 会议纪要 / memo 事项备忘：真实 .docx，固定封面、标题层、正文段落、要点列表、表格、内联图片（PNG/JPEG dataUrl，≤1.5MiB）、页眉页脚与页码、来源。spec：template、title、可选 subtitle/theme(navy|teal|burgundy)/header/footer/details:[{label,value}]/summary/`+"sections"+`:[{heading,paragraphs?,bullets?,table?:{columns,rows},image?:{dataUrl,alt?,caption?,widthPx?},pageBreakBefore?}]/sources/outputName（.docx）。
- PowerPoint — briefing 汇报演示 / review 项目复盘 / status_update 进展同步：真实 .pptx，16:9 固定版式，封面/目录/章节页/要点/表格/原生图表/图片/演讲者备注/页码。spec：template、title、可选 subtitle/theme(midnight|paper|forest)/author/footer/details/closing:{title,subtitle?,notes?}；sections:[{kind:"bullets"|"table"|"chart"|"image"|"divider",heading,lead?,bullets?,table?:{columns,rows},chart?:{type:"bar"|"line"|"pie",categories,series:[{name,values}]},image?:{dataUrl,alt?,caption?},notes?}]。表格/图表/图片/要点页容量超限会明确报错，请拆页或缩短文字；outputName 以 .pptx 结尾。
数据只进入文档，不执行公式/链接/宏；看似公式的 Excel 文本按纯文本保存；Word/PPT 拒绝本机路径、远程图片与自定义链接。结构校验与 OOXML 回读通过 ≠ 真实 Office/WPS 视觉验收；给主人时如实说明。需要把产物发主人：tool_use({tool:"qq",action:"send_file",params:{artifactId:"art_…",version:1}})。只接受受管产物，不能给任意本地文件。自主任务每日最多生成 5 份（governance.autonomyDailyOfficeCreates 可调），主人交互直接生成不计此额度；急停与额度均由执行治理统一负责。`,

  work: `【受托工作台账（tool: work，经 tool_use 按需调用；主人控制台可管理）】
只在主人明确委托或同意跟进后建项；普通聊天不自动建任务。默认先存为等待主人确认的草稿，不进入队列；主人可在控制台同意跟进（或创建时明确 autoFollowUp:true）、暂停、恢复、取消或验收。
- status / list / get：查看数量、下次到期、运行状态；list 可按 status 过滤；get 查看工作项、最近运行与历史审计（id=work_…）。
- create：仅主人可用。必填 title、sourceText（原始要求）与 acceptanceCriteria（1–12 条非空标准，可字符串数组或对象数组）。可选 nextStep、nextCheckAt（ISO 时间）、autoFollowUp（默认 false）、priority、maxRoundsPerRun（1–8，默认4）、timeBudgetMs（1000–600000，默认120000）、maxCostPerRunCny（0–5，默认0.05）。不会替模型自派工作。
- update：仅主人可改 nextStep / nextCheckAt / priority / maxRoundsPerRun / timeBudgetMs / maxCostPerRunCny / autoFollowUp；也可由控制台同意草稿跟进。
- pause / resume / cancel：仅主人控制；不删除历史产物与审计。
- report：仅工作运行内部使用（ctx 必须绑定本轮 workRunId 与 workItemId），只保存“待宿主核验的主张”，不能自行标 done、写证据或验收。完成事项时向主人汇报；受管产物用 office create 生成（自动绑定本轮归属），然后在 report.evidence 里写明 artifactId/version 与 covers（覆盖的验收标准编号 C1…）。宿主会重读同工作项、同轮次入库的产物，校验完整性、模板回读通过与全部标准覆盖后，才可自动标为完成；否则停在待主人处理。只有主人能在控制台点击验收。
后台到期执行（work.enabled=true 时由内建定时器或控制台一次检查触发）有每日运行上限（默认6）、单轮工具/模型有界，失败退避，不继承主人直聊免预算；执行在途只允许只读、本地生成受管产物与 report，禁止任何 QQ/空间/B站/小镇等对外动作。紧急停止会立即阻断。后台仅以受限 other 额度记账。`,

  initiative: `【自主总闸与新鲜事候选箱（仅主人控制台：侧栏「自主总闸」）】
由宿主 InitiativeCoordinator 统一调度，不是模型工具，模型不能自行开启、调额或发送。默认 coordinator.enabled=false / dryRun=true / friend.enabled=false；启用前需主人明确。与旧 autonomy.enabled=true 互斥，冲突时都不启动；work.enabled 独立控制是否执行到期工作。
- 总闸同一时刻只允许一个 tick；支持到期工作、公开 RSS/Atom 来源筛选，以及可关闭的朋友分享。旧自主空白时间不会并行运行。
- 影子模式只抓取、本地规范化/去重/过期/主题过滤并筛成候选推荐，候选出现在控制台；默认绝不自动发 QQ。控制台 keep / dismiss / mute 记录主人的决定。
- 朋友分享默认关闭，只在总闸开启、dryRun=false、friend.enabled=true、主人私聊通道可用且未暂停/急停时，才可能发送主人已经 keep 且来源仍启用的候选。只发固定主人私聊，每天最多1条（并占主动消息总上限2条）；夜间免打扰，主人未回应有降温冷却，失败/待核对退避。发送前主人静音来源或暂停会取消；已调用网络的发送若超时/缺回执记为待核对且绝不自动重试，不算确认送达。
- 模型采用共享每日次数与预算限制；未启用、免打扰、预算/额度不足、急停或旧自主冲突时报告原因，不调用模型。抓取失败会自动退避，故障可见。
- 控制台可查看来源健康、候选原文链接、筛选说明、费用、审计元数据，添加公开源、静音/恢复来源、暂停/恢复朋友分享、立即检查（仍受同一总闸、急停、预算与免打扰治理）。`,

  media: `【媒体、文档与文件柜（tool: media）】
动作 action：
- files_list / files_read / files_save: 读写主人文件柜（自动禁止读取 index.jsonl 与密钥文件）。
- diagram_function / diagram_curve / diagram_mindmap: 本地精准绘制函数图/极坐标曲线/思维导图 PNG。
- pdf_check / pdf_outline / doc_read / pdf_read / pdf_figure / spill_read: 先用 pdf_check 快速体检或 pdf_outline 获取章节目录；pdf_read 支持 chapter="7" / pages="10-15" / ocr="auto"|"deepseek"|"local" 阅读扫描件；pdf_figure 按 page 或 chapter+figure 截取插图 PNG；doc_read 支持 doc/docx/wps/xlsx/xls/pptx/ppt/pdf；长结果返回 spillId 时可用 spill_read(id, offset, maxChars) 分段续读。
- audio_transcribe / audio_status: 转写文件柜或媒体目录内的 mp3/wav/m4a/amr 等音频文件，或查看音频转写配置状态。
- webimg_search / webimg_preload / webimg_pick / webimg_list: 搜索网页图；传 preload=true 或用 webimg_preload 生成编号联系表（看图后再调 webimg_pick(batchId, indices) 只保存挑中的图）。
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
- webimg_search(download=true) 会把搜到的图顺带存进图片夹（满了只留 webimg 缓存）。搜到后可直接 qq(action="send_image", url=<图片地址>) 发出去，不必先下载。`,

  rss: `【RSS 订阅聚合工具（tool: rss，0 token 抓取 + 按需整理）】
动作 action：
- list_feeds: 查看已订阅源与最近缓存文章列表。
- add_feed / remove_feed: 添加或移除 RSS/Atom 订阅（参数 url, name?, category? / id?）。
- fetch / digest: 立即抓取未读更新并按 GUID 自动去重（强制经 safeFetch 公网校验）。`,
};

export function helpTopicsOverview() {
  return Object.keys(HELP_TOPICS).join(' / ');
}

export function getHelpText(topic = '', catalog = null) {
  const key = String(topic || '').trim().toLowerCase();
  if (!key || key === 'list' || key === 'all') {
    if (catalog && Array.isArray(catalog.categories)) {
      const lines = [
        `全量分层工具目录（共 ${catalog.totalTools} 个工具，不设总数上限；其中 ${catalog.frequentCount} 个固定在常用工具列，其余用 tool_use 调用）：`,
      ];
      for (const cat of catalog.categories) {
        lines.push(`\n◆ ${cat.label}（${cat.id}）— ${cat.desc || ''}`);
        for (const t of cat.tools || []) {
          const slot = t.frequent ? '常用工具列' : '扩展 · tool_use';
          const state = t.enabled ? '' : ' [已停用]';
          lines.push(`  - [${t.subLabel || t.name}] ${t.name} (${slot}${state}): ${t.overview}`);
        }
      }
      lines.push('\n示例：tool_help(topic="qzone") 或 tool_use(tool="qzone", action="profile", params={})');
      return lines.join('\n');
    }
    return [
      '可用工具说明书专题（按需传入 topic 查询详细参数与边界）：',
      ...Object.keys(HELP_TOPICS).map((k) => `- ${k}: ${HELP_TOPICS[k].split('\n')[0]}`),
      '',
      '示例：tool_help(topic="qq") 或 tool_help(topic="qzone")',
    ].join('\n');
  }
  if (HELP_TOPICS[key]) return HELP_TOPICS[key];
  if (catalog && Array.isArray(catalog.categories)) {
    for (const cat of catalog.categories) {
      if (cat.id.toLowerCase() === key) {
        return [
          `【大类：${cat.label}（${cat.id}）】${cat.desc || ''}`,
          ...(cat.tools || []).map((t) => `- ${t.name} [${t.subLabel || t.name}] (${t.frequent ? '常用列' : 'tool_use'}): actions=${(t.actions || []).join(', ')}${t.example ? ` | 示例: ${t.example}` : ''}`),
        ].join('\n');
      }
      const hit = (cat.tools || []).find((t) => t.name.toLowerCase() === key);
      if (hit) {
        return [
          `【${hit.name}（归属大类：${cat.label} / ${hit.subLabel || hit.name}）】`,
          hit.description || hit.overview,
          hit.actions?.length ? `可用 action: ${hit.actions.join(', ')}` : '',
          hit.example ? `示例参数: ${hit.example}` : '',
          hit.frequent ? '调用方式：直接调用或 tool_use' : `调用方式：tool_use(tool="${hit.name}", action="...", params={...})`,
        ].filter(Boolean).join('\n');
      }
    }
  }
  return `未找到专题「${key}」。可选专题：${helpTopicsOverview()}`;
}
