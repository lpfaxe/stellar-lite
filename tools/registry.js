import {resolveToolInvocation} from './invocation.js';
import { getHelpText, helpTopicsOverview } from './help.js';

export const CORE_PINNED_TOOLS = ['tool_help', 'tool_use'];
export const DEFAULT_FREQUENT_TOOLS = ['tool_help', 'tool_use', 'qq', 'memory', 'notes', 'media', 'web', 'bili'];

export const TOOL_CATEGORIES = [
  {
    id: 'qq',
    label: 'QQ 工具',
    desc: 'QQ 消息收发、看图/语音转写/读文件、表情黑话，以及 QQ 空间说说浏览与发布互动',
  },
  {
    id: 'memory',
    label: '记忆与笔记',
    desc: 'SQLite 分层记忆库、全端收件箱、主人记事本与角色私人笔记',
  },
  {
    id: 'media',
    label: '媒体与文档',
    desc: '文件柜、PDF 前置体检与分页阅读、音频转写、绘图与图片夹',
  },
  {
    id: 'web',
    label: '网络与资讯',
    desc: '安全公网搜索/正文抓取与 RSS 订阅聚合',
  },
  {
    id: 'bili',
    label: 'B站工具',
    desc: '搜视频、看懂视频与字幕(.srt)、故事板画面索引追问及互动',
  },
  {
    id: 'town',
    label: '鱼缸小镇',
    desc: '鱼缸小镇真实接口查询、位置互动与日志（可选）',
  },
  {
    id: 'system',
    label: '工具导航',
    desc: '按大类/子类查询说明书（tool_help）及调用全量扩展工具（tool_use）',
  },
];

const BUILTIN_TOOL_SPECS = [
  {
    name: 'tool_help',
    category: 'system',
    subGroup: 'system.help',
    subLabel: '分层说明书',
    overview: `tool_help: 按大类或工具名查询详细参数、动作清单与使用规则（专题：${helpTopicsOverview()}）。`,
    description: '按需查工具动作、参数与规则；topic="list" 返回全量目录。',
    actions: ['list', 'tool_use', 'qq', 'qzone', 'bili', 'memory', 'notepad', 'notes', 'media', 'media_image', 'web', 'town', 'rss', 'office', 'work'],
    example: '{"topic":"qq"}',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '工具名或主题；list 返回全量目录。' },
      },
    },
  },
  {
    name: 'tool_use',
    category: 'system',
    subGroup: 'system.dispatch',
    subLabel: '全量工具调度器',
    overview: 'tool_use: 通用分层工具调用入口——突破工具列数量上限，可按 tool + action + params 调用任意未放入常用列的扩展工具（如 qzone / notepad / notes / rss / town 及后续新增工具）。',
    description: '扩展工具调度：先 tool_help(topic) 查参，再传 tool/action/params。',
    actions: ['dispatch'],
    example: '{"tool":"qzone","action":"profile","params":{}}',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: '目标工具名（如 qzone / notepad / rss / town / 或扩展工具名）' },
        action: { type: 'string', description: '目标工具的 action 动作名' },
        params: { type: 'object', description: '传给目标工具的参数对象' },
      },
      required: ['tool', 'action'],
    },
  },
  {
    name: 'qq',
    category: 'qq',
    subGroup: 'qq.chat',
    subLabel: 'QQ 聊天、媒体与空间分流',
    overview: 'qq: QQ 消息收发（7:3 交错回复、表情+已读+收尾）、看图/听语音转写(transcribe_audio)/读文档(.docx/.doc/.wps/.xlsx/.xls/.pptx/.pdf)、表情收藏、通讯录待办；send_file 只把 office 受管产物发给主人本人私聊；send_cabinet_file 只把当前角色文件柜里的单文件发给主人本人私聊（≤128MiB 直发；>128MiB 且 ≤512MiB 无损临时 zip 压到 ≤128MiB 才发）；send_image 支持受控作品 artifactId(vis_…)；并支持通过 qzone_*（如 qzone_post/qzone_card）直接调用同大类下的 QQ 空间说说。',
    description: 'QQ 聊天/空间：send,reply_and_finish,read_file,send_file,send_cabinet_file；详见 tool_help。',
    actions: ['send', 'reply_and_finish', 'snapshot', 'unread', 'detail', 'images', 'read_file', 'transcribe_audio', 'send_image', 'send_file', 'send_cabinet_file', 'wait', 'mark_read', 'close', 'wake_config', 'active_members', 'forward', 'poke', 'stickers_list', 'sticker_image', 'sticker_send', 'sticker_collect', 'slang_query', 'slang_submit', 'share_card', 'contacts', 'ask_owner', 'todo', 'list_groups', 'status', 'now', 'qzone_profile', 'qzone_list', 'qzone_feeds', 'qzone_detail', 'qzone_card', 'qzone_post', 'qzone_delete', 'qzone_react'],
    example: '{"action":"reply_and_finish","key":"private:123","token":"<令牌>","messages":["看到了"]}',
    firstUseNotice: '【QQ 首用提醒】文本输出不会发给对方，必须调 reply_and_finish 或 send；约7成用1条一句说完，3成有转折补充再发2条，私聊回最新一句不传 replyToMessageId；主人要求去指定群或给好友发消息时，调 qq(action="send", key="group:<群号>", messages=[...])（跨会话可传当前令牌或省略 token）；看图用 images(messageId)，听语音/音频文件用 transcribe_audio(messageId)，收表情可直接传 messageId 给 sticker_collect，读表格/文档调 read_file(messageId)；发说说可调 qq(action="qzone_post", ...) 或 tool_use(tool="qzone", action="post", ...)。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        key: { type: 'string' },
        token: { type: 'string' },
        messages: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        text: { type: 'string' },
        replyToMessageId: { type: 'string' },
        atUserId: { type: 'string' },
        throughSeq: { type: 'number' },
        close: { type: 'boolean' },
        afterSeq: { type: 'number' },
        messageId: { type: 'string' },
        name: { type: 'string', description: 'send_cabinet_file 文件柜单文件名（不含路径）' },
        filePath: { type: 'string' },
        artifactId: { type: 'string', description: 'send_file:art_…; send_image:vis_…' },
        version: { type: 'number', description: 'send_file 版本号，省略取最新' },
        remark: { type: 'string' },
        emotion: { type: 'string' },
        inspect: { type: 'boolean' },
        forwardId: { type: 'string' },
        purpose: { type: 'string' },
        timeoutMs: { type: 'number' },
        quietMs: { type: 'number' },
        maxChars: { type: 'number' },
        maxPages: { type: 'number' },
        maxRows: { type: 'number' },
        startPage: { type: 'number' },
        endPage: { type: 'number' },
        config: { type: 'object' },
        summary: { type: 'string' },
        nextOpening: { type: 'string' },
        usedMemoryIds: { type: 'array', items: { type: 'string' }, description: '本轮参考到的记忆 ID' },
        targetUserId: { type: 'string' },
        stickerId: { type: 'string' },
        query: { type: 'string' },
        term: { type: 'string' },
        context: { type: 'string' },
        question: { type: 'string' },
        questionId: { type: 'string' },
        answer: { type: 'string' },
        actionMode: { type: 'string' },
        dueAt: { type: 'string' },
        target: { type: 'string' },
        status: { type: 'string' },
        id: { type: 'string' },
        url: { type: 'string' },
        language: { type: 'string' },
        withEvents: { type: 'boolean' },
        prompt: { type: 'string' },
        scope: { type: 'string' },
        uin: { type: 'string' },
        num: { type: 'number' },
        image: { type: 'string' },
        right: { type: 'number' },
        tid: { type: 'string' },
        type: { type: 'string' },
        go: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'qzone',
    category: 'qq',
    subGroup: 'qq.qzone',
    subLabel: 'QQ 空间说说（归属 QQ 大类）',
    overview: 'qzone（归属 QQ 工具大类 · 空间说说）: 查看 QQ 空间资料/自己与好友说说、图文详情、演练与发布/删除说说、点赞/评论互动。「好友爱看」= public_feeds（公开推荐动态流，含正文/图片/点赞评论）。原生说说视频用 video_watch 抽帧看图+语音/音效识别；独立的视频流 tab 仍没有接口。',
    description: 'QQ空间工具（归属QQ大类）。action:profile,list,feeds,public_feeds,detail,card,video_watch,post,delete,react；写go:true。',
    actions: ['profile', 'list', 'feeds', 'public_feeds', 'detail', 'card', 'video_watch', 'post', 'delete', 'react'],
    example: '{"action":"post","text":"今日天气不错","right":4,"go":false}',
    firstUseNotice: '【空间首用提醒】你可以自主逛好友空间、点赞、评论和发说说（写操作传 go: true），无每日条数限制；但别刷屏、别对同一条重复点，仅允许使用合法媒体目录图片，对外文字受隐私闸保护。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        scope: { type: 'string' },
        uin: { type: 'string' },
        num: { type: 'number' },
        text: { type: 'string' },
        image: { type: 'string' },
        right: { type: 'number' },
        targets: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        tid: { type: 'string' },
        url: { type: 'string' },
        type: { type: 'string' },
        cid: { type: 'string' },
        cuin: { type: 'string' },
        time: { type: 'number' },
        index: { type: 'number' },
        detailLevel: { type: 'string', enum: ['fast', 'detailed'], default: 'fast' },
        atSec: { type: 'number' },
        query: { type: 'string' },
        refresh: { type: 'boolean' },
        startSec: { type: 'number' },
        durationSec: { type: 'number' },
        maxFrames: { type: 'number' },
        withFrames: { type: 'boolean' },
        withAudio: { type: 'boolean' },
        withAsr: { type: 'boolean' },
        prompt: { type: 'string' },
        withImages: { type: 'boolean' },
        go: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili',
    category: 'bili',
    subGroup: 'bili.video',
    subLabel: 'B站视频与互动',
    overview: 'bili: B站无 shell 工具（搜视频/推荐/选题/字幕/故事板索引/片段抽帧与音效(video_clip)/评论/动态/三连/私信/分享）。',
    description: 'B站工具（写需go:true）：检索、字幕、故事板、视频索引/查询/片段、评论、动态、互动等；详见 tool_help("bili")。',
    actions: ['status', 'feed', 'focus', 'debrief', 'subtitles', 'find', 'video_index', 'video_query', 'video_clip', 'link', 'search', 'comments', 'comment_digest', 'likes', 'watch_history', 'today', 'my', 'dynamic_list', 'fish_guard', 'score', 'comment_post', 'comment_del', 'dynamic_post', 'daily_dynamic', 'share_dynamic', 'share_to_qq', 'fav', 'triple', 'dm', 'danmaku', 'diary', 'report'],
    example: '{"action":"find","bvid":"BV1xx411c7mD","query":"核心架构"}',
    firstUseNotice: '【B站首用提醒】写操作（评论/动态/收藏/三连/私信/弹幕）默认演练（dryRun），确认后再传 go: true 执行；严禁在公开评论或动态里出现主人或自己的真实号码。看完视频后用 memory(action="zone_save", zone="bili", text=…) 记一条精简见闻。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        bvid: { type: 'string' },
        url: { type: 'string' },
        query: { type: 'string' },
        detailLevel: { type: 'string', enum: ['fast', 'detailed'], default: 'fast' },
        atSec: { type: 'number' },
        p: { type: 'number' },
        page: { type: 'number' },
        cid: { type: 'string' },
        t: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        timeline: { type: 'boolean' },
        startSec: { type: 'number' },
        durationSec: { type: 'number' },
        withFrames: { type: 'boolean' },
        withAudio: { type: 'boolean' },
        withAsr: { type: 'boolean' },
        maxFrames: { type: 'number' },
        prompt: { type: 'string' },
        withCover: { type: 'boolean' },
        oid: { type: 'number' },
        roomId: { type: 'string' },
        receiverMid: { type: 'string' },
        text: { type: 'string' },
        message: { type: 'string' },
        score: { type: 'number' },
        n: { type: 'number' },
        limit: { type: 'number' },
        kind: { type: 'string' },
        key: { type: 'string' },
        note: { type: 'string' },
        root: { type: 'string' },
        parent: { type: 'string' },
        rpid: { type: 'string' },
        sub: { type: 'string' },
        refresh: { type: 'boolean' },
        go: { type: 'boolean' },
        force: { type: 'boolean' },
        mode: { type: 'string' },
        socialToken: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory',
    category: 'memory',
    subGroup: 'memory.store',
    subLabel: 'SQLite 分层记忆与收件箱',
    overview: 'memory: SQLite 分层记忆库（五区/主体页/情景与原话/人物事实/侧写/见闻/话题原文按需检索）及当日全端收件箱读写。',
    description: '记忆/收件箱: regions,catalog,search,archive_search,archive_read,archive_inbox,read_topic,promote_topic,suppress,supersede,pages,read_page,save_page,scenes,read_scene,save_scene,facts_list,fact_save,fact_delete,claim_save,claim_history,profiles,profile_save,zone_save,zone_notes,inbox,inbox_ack,inbox_stats。',
    actions: ['regions','catalog','search','archive_search','archive_read','archive_inbox','read_topic', 'promote_topic', 'suppress', 'supersede', 'pages', 'read_page', 'save_page', 'scenes', 'read_scene', 'save_scene', 'facts_list', 'fact_save', 'fact_delete', 'claim_save', 'claim_history', 'profiles', 'profile_save', 'zone_save', 'zone_notes', 'inbox', 'inbox_ack', 'inbox_stats'],
    example: '{"action":"search","query":"杭州"}',
    firstUseNotice: '【记忆首用提醒】群聊严禁泄漏 private/secret 事实、页与情景；先认人查本人/按对象查，读到别人的事只给结论不转述细节，没查到就直说不记得，不要编造。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        query: { type: 'string' },
        topicId: { type: 'string' },
        from:{type:'string',description:'显式档案查询开始日期 YYYY-MM-DD'},to:{type:'string'},timezone:{type:'string'},cursor:{type:'string'},recordId:{type:'number'},recordKind:{type:'string'},offset:{type:'number'},afterSeq:{type:'number'},offsetChars:{type:'number'},maxChars:{type:'number'},
        ids: { type: 'array', items: { type: 'string' } },
        topicIds: { type: 'array', items: { type: 'string' } },
        oldId: { type: 'string' },
        newId: { type: 'string' },
        suppressed: { type: 'boolean' },
        includeSuperseded: { type: 'boolean' },
        pageId: { type: 'string' },
        sceneId: { type: 'string' },
        regionId: { type: 'string' },
        subjectId: { type: 'string' },
        ownerId: { type: 'string' },
        scope: { type: 'string' },
        kind: { type: 'string' },
        label: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        text: { type: 'string' },
        relation: { type: 'string', description: 'claim_save: new|corrected|rectified|cancelled|supplemented|reaffirmed' },
        targetId: { type: 'string', description: 'claim_save/claim_history 原事实 id' },
        evidence: { type: 'string', description: 'claim_save: 主人当前私聊原话摘录' },
        idempotencyKey: { type: 'string', description: 'claim_save 幂等键' },
        summary: { type: 'string' },
        pattern: { type: 'string' },
        responseHint: { type: 'string' },
        persona: { type: 'string' },
        detail: { type: 'string' },
        cues: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        links: { type: 'array', items: { type: 'string' } },
        sources: { type: 'array', items: { type: 'string' } },
        privacy: { type: 'string' },
        status: { type: 'string' },
        weight: { type: 'number' },
        importance: { type: 'number' },
        zone: { type: 'string' },
        reason: { type: 'string' },
        full: { type: 'boolean' },
        limit: { type: 'number' },
        id: { type: 'string' },
        date: { type: 'string' },
        source: { type: 'string' },
        notifyOwner: { type: 'string' },
        note: { type: 'string' },
        windowMinutes: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'notepad',
    category: 'memory',
    subGroup: 'memory.notepad',
    subLabel: '主人长记事本（归属记忆与笔记大类）',
    overview: 'notepad（归属记忆与笔记大类 · 主人记事本）: 主人专用长文本记事本（流程/模板/设定，默认不占上下文，仅主人私聊可用）。',
    description: '主人长记事本（归属记忆与笔记大类）。action: list, search, read, save, update, delete。',
    actions: ['list', 'search', 'read', 'save', 'update', 'delete'],
    example: '{"action":"list"}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        query: { type: 'string' },
        tags: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'notes',
    category: 'memory',
    subGroup: 'memory.notes',
    subLabel: '私人笔记',
    overview: 'notes: 你自己的私人笔记（不是主人记事本）。记录想法/资料/待办，标题自拟，数量不限；可按需读取、搜索、修改、删除，总量上限 256MB。',
    description: '私人笔记。action:list/stats/read/search/save/update/delete；整理只读预览:plan/review/archive/recall（origin=self|external|unknown，用户来源与纠正关系仅宿主可写，网页资料保留 sourceRefs）。apply/restore 须已认证主人控制台预览确认，模型不能写入/撤销。',
    actions: ['list', 'stats', 'read', 'search', 'save', 'update', 'delete', 'plan', 'review', 'archive', 'recall'],
    example: '{"action":"save","title":"今天想到的事","text":"..."}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        query: { type: 'string' },
        planId: { type: 'string' },
        archiveId: { type: 'string' },
        force: { type: 'boolean' },
        origin: { type: 'string', enum: ['self', 'external', 'unknown'] },
        sourceRefs: { type: 'array', items: { type: 'string' } },
        offset: { type: 'number' },
        maxChars: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'media',
    category: 'media',
    subGroup: 'media.docs_and_images',
    subLabel: '文档体检、音频转写、绘图与图片夹',
    overview: 'media: 文件柜、Office/PDF精读、分段续读、批量挑图、音频转写与音效识别(audio_events)、绘图与图片夹。抖音 douyin_browse 推荐/搜索，douyin_browser_watch 对主人上传的视频附件抽帧，原 douyin_watch/douyin_query 见 tool_help(media)。diagram_visual 文本支持 $...$ 数学排版（\\frac 分式、\\sqrt、上下标、\\ge 等；详见 tool_help(media_visual)）。',
    description: '媒体:文件柜、PDF/文档、绘图、图片、音频、视频；douyin_browse 推荐/搜索，douyin_browser_watch 附件抽帧；详见 tool_help(media)。',
    actions: ['files_list', 'files_read', 'files_save', 'pdf_check', 'pdf_outline', 'doc_read', 'pdf_read', 'pdf_figure', 'spill_read', 'audio_transcribe', 'audio_events', 'audio_status', 'diagram_function', 'diagram_curve', 'diagram_mindmap', 'diagram_visual', 'diagram_last', 'diagram_clear_last', 'webimg_search', 'webimg_preload', 'webimg_pick', 'webimg_list', 'image_list', 'image_save', 'image_delete', 'douyin_read', 'douyin_watch', 'douyin_query', 'douyin_browse', 'douyin_browser_watch', 'vlog_status'],
    example: '{"action":"files_list"}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        name: { type: 'string' },
        text: { type: 'string' },
        path: { type: 'string' },
        url: { type: 'string' },
        query: { type: 'string' },
        id: { type: 'string' },
        spillId: { type: 'string' },
        offset: { type: 'number' },
        chapter: { oneOf: [{ type: 'number' }, { type: 'string' }] },
        pages: { type: 'string' },
        page: { type: 'number' },
        figure: { type: 'string' },
        ocr: { type: 'string' },
        maxChars: { type: 'number' },
        maxPages: { type: 'number' },
        startPage: { type: 'number' },
        endPage: { type: 'number' },
        samplePages: { type: 'number' },
        maxRows: { type: 'number' },
        language: { type: 'string' },
        withEvents: { type: 'boolean' },
        prompt: { type: 'string' },
        maxDurationSec: { type: 'number' },
        includeSed: { type: 'boolean' },
        includeCaption: { type: 'boolean' },
        functions: { type: 'array', items: { type: 'object' } },
        curves: { type: 'array', items: { type: 'object' } },
        tree: { type: 'object' },
        spec: { type: 'object' },
        n: { type: 'number' },
        download: { type: 'boolean' },
        preload: { type: 'boolean' },
        batchId: { type: 'string' },
        indices: { type: 'array', items: { type: 'number' } },
        saveToImages: { type: 'boolean' },
        urls: { type: 'array', items: { type: 'string' } },
        base64: { type: 'string' },
        mediaType: { type: 'string' },
        detailLevel: { type: 'string', enum: ['fast', 'detailed'] },
        watchRef: { type: 'string' },
        attachmentRef: { type: 'string' },
        atSec: { type: 'number' },
        q: { type: 'string' },
        refresh: { type: 'boolean' },
        maxImages: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'web',
    category: 'web',
    subGroup: 'web.search',
    subLabel: '公网搜索与抓取',
    overview: 'web: 安全公网关键词搜索与网页正文抓取（SSRF 与内网地址硬拦截）。',
    description: '公网搜索阅读：search/fetch/read/crawl；fetch/read 用 docId+offset 续读，crawl 同源多页守robots。',
    actions: ['search', 'fetch', 'read', 'crawl'],
    example: '{"action":"search","query":"DeepSeek V3"}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        query: { type: 'string' },
        url: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'rss',
    category: 'web',
    subGroup: 'web.rss',
    subLabel: 'RSS 订阅聚合（归属网络与资讯大类）',
    overview: 'rss（归属网络与资讯大类 · RSS 订阅）: 前沿技术博客/GitHub Releases 等 RSS/Atom 订阅管理与新内容拉取（带 GUID 去重与公网校验）。',
    description: 'RSS/Atom 订阅聚合工具（归属网络与资讯大类）。action: list_feeds, add_feed, remove_feed, fetch, digest。',
    actions: ['list_feeds', 'add_feed', 'remove_feed', 'fetch', 'digest'],
    example: '{"action":"fetch"}',
    firstUseNotice: '【RSS 首用提醒】订阅拉取受公网 SSRF 防护限制，已自动按 GUID 去重；仅汇报新条目即可。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        url: { type: 'string' },
        name: { type: 'string' },
        category: { type: 'string' },
        id: { type: 'string' },
        limit: { type: 'number' },
        markSeen: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'town',
    category: 'town',
    subGroup: 'town.world',
    subLabel: '鱼缸小镇世界',
    overview: 'town: 鱼缸小镇（默认关闭）。status 看在线与桥接；bonds/lobby/record/receipts/social/week/room/album/events/visits/jingyu/look 只读；album_get 取本角色相册图片，album_send 按主人当前QQ私聊请求发送照片；act/play/visit/goto/photo/song/social_do/jingyu_do/phone_send/agency/bless/card 真正提交并花钱。',
    description: '鱼缸小镇工具（真实接口）。action: status, bonds, lobby, record, receipts, social, week, room, album, album_get, album_send, events, visits, visit_lines, jingyu, look, isle_static, act, play, visit, goto, signup_cancel, photo, song, social_do, jingyu_do, phone_send, agency, bless, consent, card, photo_rate, look_update；别名 snapshot→status、recall→visits。',
    actions: ['status', 'bonds', 'lobby', 'record', 'receipts', 'social', 'week', 'room', 'album', 'album_get', 'album_send', 'events', 'visits', 'visit_lines', 'jingyu', 'look', 'isle_static', 'act', 'play', 'visit', 'goto', 'signup_cancel', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'consent', 'card', 'photo_rate', 'look_update'],
    example: '{"action":"lobby"}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        topic: { type: 'string', description: 'look 查什么：我的/地/楼/铺位/店/订单/缺的/统计/镇规/怎么做/我的店/价/地图/样子/田/镇民/住宿/玩的/估价/流水（默认 我的）' },
        panel: { type: 'string', description: '我的 的细分，如 流水' },
        query: { type: 'string' },
        text: { type: 'string' },
        location: { type: 'string' },
        world: { type: 'object' },
        do: { type: 'string' },
        ref: { type: 'string' },
        page: { type: 'number' },
        limit: { type: 'number' },
        days: { type: 'number' },
        after: { type: 'string' },
        before: { type: 'string' },
        id: { type: 'string' },
        section: { type: 'string' },
        have: { type: 'string' },
        spot: { type: 'string' },
        near: { type: 'string' },
        kind: { type: 'string' },
        verb: { type: 'string' },
        good: { type: 'string' },
        max_coin: { type: 'number' },
        more: { type: 'object' },
      },
      required: ['action'],
    },
  },
];

function cloneSpec(s) {
  return {
    ...s,
    actions: Array.isArray(s.actions) ? [...s.actions] : [],
    parameters: s.parameters ? JSON.parse(JSON.stringify(s.parameters)) : { type: 'object', properties: {} },
  };
}

export class ToolRegistry {
  constructor({ getConfig, handlers = {}, governor = null }) {
    this.getConfig = getConfig;
    this.handlers = { ...handlers };
    this.governor = governor;
    this._categories = TOOL_CATEGORIES.map((c) => ({ ...c }));
    this._specs = BUILTIN_TOOL_SPECS.map(cloneSpec);
    this._dynamicVersion = 0;
    this._openAiCache = new Map();
    this._overviewCache = new Map();
  }

  /**
   * 动态注册新工具（不设总数上限）：可指定既有 category（如 qq / bili / media）或新建大类。
   */
  registerTool(spec, handler) {
    if (!spec || typeof spec !== 'object' || !String(spec.name || '').trim()) {
      throw new Error('registerTool 需要有效的 spec.name');
    }
    if (typeof handler !== 'function') {
      throw new Error(`registerTool(${spec.name}) 需要传入执行函数 handler`);
    }
    const name = String(spec.name).trim();
    if (CORE_PINNED_TOOLS.includes(name)) {
      throw new Error(`保留工具名 ${name} 不允许覆盖`);
    }
    const catId = String(spec.category || 'other').trim() || 'other';
    if (!this._categories.some((c) => c.id === catId)) {
      this._categories.push({
        id: catId,
        label: String(spec.categoryLabel || catId),
        desc: String(spec.categoryDesc || `扩展工具大类：${catId}`),
      });
    }
    const normalized = cloneSpec({
      category: catId,
      subGroup: String(spec.subGroup || `${catId}.${name}`),
      subLabel: String(spec.subLabel || name),
      overview: String(spec.overview || `${name}: ${spec.description || '扩展工具'}`),
      description: String(spec.description || spec.overview || name),
      actions: Array.isArray(spec.actions) ? spec.actions : [],
      example: String(spec.example || ''),
      firstUseNotice: String(spec.firstUseNotice || ''),
      parameters: spec.parameters || { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
      ...spec,
      name,
    });
    const idx = this._specs.findIndex((s) => s.name === name);
    if (idx >= 0) this._specs[idx] = normalized;
    else this._specs.push(normalized);
    this.handlers[name] = handler;
    this._dynamicVersion += 1;
    this._openAiCache.clear();
    this._overviewCache.clear();
    return normalized;
  }

  specs() {
    return this._specs;
  }

  allToolNames() {
    return this._specs.map((s) => s.name);
  }

  frequentToolNames() {
    const cfgFreq = this.getConfig()?.tools?.frequent;
    const base = Array.isArray(cfgFreq) && cfgFreq.length ? cfgFreq : DEFAULT_FREQUENT_TOOLS;
    const valid = new Set(this._specs.map((s) => s.name));
    const picked = [];
    for (const pinned of CORE_PINNED_TOOLS) {
      if (valid.has(pinned) && !picked.includes(pinned)) picked.push(pinned);
    }
    for (const raw of base) {
      const name = String(raw || '').trim();
      if (valid.has(name) && !picked.includes(name)) picked.push(name);
    }
    return picked;
  }

  isFrequent(name) {
    return this.frequentToolNames().includes(String(name || ''));
  }

  isToolEnabled(name) {
    const cfg = this.getConfig?.() || {};
    const enabledMap = cfg.tools?.enabled || {};
    if (CORE_PINNED_TOOLS.includes(name)) return true;
    if (name === 'town' && cfg.town?.enabled === false) return false;
    if (name === 'tieba' && (cfg.tieba?.enabled !== true || enabledMap.tieba === false)) return false;
    return enabledMap[name] !== false;
  }

  /**
   * 仅把「常用工具列」作为直接 function tool 暴露给模型，兼顾 KV-Cache 前缀稳定性；
   * 未放入常用列的工具仍全部存在于分级目录中，可通过 tool_use(tool, action, params) 或大类转调按需调用，总数不设上限。
   */
  openAiTools() {
    const names = this.frequentToolNames();
    const cacheKey = `${this._dynamicVersion}|${names.join(',')}`;
    const hit = this._openAiCache.get(cacheKey);
    if (hit) return hit;
    const specMap = new Map(this._specs.map((s) => [s.name, s]));
    const built = names
      .map((name) => specMap.get(name))
      .filter(Boolean)
      .map((s) => ({
        type: 'function',
        function: {
          name: s.name,
          // Keep the frequently exposed tool catalog compact; full usage remains in tool_help and specs().
          description:s.name==='memory'?'记忆：search、read_topic、facts_list、claim_save；明确回顾用 archive_search/archive_read/ archive_inbox。详情见 tool_help。':String(s.description||'').length>140?String(s.description).slice(0,139)+'…':s.description,
          parameters: s.name==='memory'?{...s.parameters,properties:Object.fromEntries(Object.entries(s.parameters.properties||{}).map(([k,v])=>{const {description,...shape}=v;return [k,shape];}))}:s.parameters,
        },
      }));
    if (this._openAiCache.size > 16) this._openAiCache.clear();
    this._openAiCache.set(cacheKey, built);
    return built;
  }

  catalog() {
    const freqSet = new Set(this.frequentToolNames());
    const catMap = new Map(this._categories.map((c) => [c.id, { ...c, tools: [] }]));
    for (const s of this._specs) {
      const catId = s.category || 'other';
      if (!catMap.has(catId)) {
        catMap.set(catId, { id: catId, label: catId, desc: '', tools: [] });
      }
      catMap.get(catId).tools.push({
        name: s.name,
        category: catId,
        subGroup: s.subGroup || `${catId}.${s.name}`,
        subLabel: s.subLabel || s.name,
        overview: s.overview,
        description: s.description,
        actions: Array.isArray(s.actions) ? [...s.actions] : [],
        example: s.example || '',
        frequent: freqSet.has(s.name),
        core: CORE_PINNED_TOOLS.includes(s.name),
        enabled: this.isToolEnabled(s.name),
      });
    }
    return {
      unlimited: true,
      totalTools: this._specs.length,
      frequentCount: freqSet.size,
      frequent: [...freqSet],
      categories: [...catMap.values()].filter((c) => c.tools.length > 0),
    };
  }

  overviewText() {
    const cat = this.catalog();
    const disabledFlags = cat.categories.flatMap((g) => g.tools.map((t) => `${t.name}:${t.enabled ? 1 : 0}`)).join(',');
    const cacheKey = `${this._dynamicVersion}|${cat.frequent.join(',')}|${disabledFlags}`;
    const hit = this._overviewCache.get(cacheKey);
    if (hit) return hit;
    const lines = [];
    lines.push('【常用工具列（可直接按工具名调用，前缀固定）】');
    for (const group of cat.categories) {
      const freqTools = group.tools.filter((t) => t.frequent);
      if (!freqTools.length) continue;
      lines.push(`◆ ${group.label}（${group.id}）：`);
      for (const t of freqTools) {
        const off = t.enabled ? '' : ' [已停用]';
        lines.push(`  - ${t.overview}${off}`);
      }
    }

    const extTools = [];
    for (const group of cat.categories) {
      for (const t of group.tools) {
        if (!t.frequent) extTools.push({ group, tool: t });
      }
    }
    if (extTools.length) {
      lines.push('');
      lines.push('【扩展分层工具目录（工具数量不设上限 · 需先用 tool_help(topic) 查参，再用 tool_use(tool, action, params) 调用）】');
      for (const group of cat.categories) {
        const items = group.tools.filter((t) => !t.frequent);
        if (!items.length) continue;
        lines.push(`◆ ${group.label}（${group.id}）：`);
        for (const t of items) {
          const off = t.enabled ? '' : ' [已停用]';
          lines.push(`  - [${t.subLabel}] ${t.name}: ${t.overview}${off}`);
        }
      }
    }
    const text = lines.join('\n');
    if (this._overviewCache.size > 16) this._overviewCache.clear();
    this._overviewCache.set(cacheKey, text);
    return text;
  }

  firstUseNotice(name) {
    return this._specs.find((s) => s.name === name)?.firstUseNotice || '';
  }

  async execute(name, args = {}, ctx = {}) {
    if (name === 'tool_help') {
      return getHelpText(args?.topic, this.catalog());
    }

    if (name === 'tool_use') {
      const target = String(args?.tool || '').trim();
      if (!target) throw new Error('tool_use 需要指定目标工具名 tool');
      if (target === 'tool_use') throw new Error('tool_use 不能递归调用自身');
      if (target === 'tool_help') return getHelpText(args?.params?.topic || args?.topic || args?.action, this.catalog());
      return await this.execute(target, resolveToolInvocation(name,args).args, ctx);
    }

    // 分层兼容：qq 大类可直接转调 qq.qzone（例如 qq(action="qzone_post") 或 qq(action="qzone", subAction="post")）
    if (name === 'qq') {
      const act = String(args?.action || '').trim().toLowerCase();
      if (act === 'qzone' || act.startsWith('qzone_')) {
        const subAct = act === 'qzone'
          ? String(args?.subAction || 'list').trim()
          : act.slice('qzone_'.length);
        const { subAction: _sa, ...rest } = args || {};
        return await this.execute('qzone', { ...rest, action: subAct }, ctx);
      }
    }

    if (!this.isToolEnabled(name)) {
      throw new Error(`工具「${name}」已在控制台配置中停用`);
    }
    const fn = this.handlers[name];
    if (typeof fn !== 'function') {
      throw new Error(`未注册的工具：${name}。可通过 tool_help(topic="list") 查看全部分层工具（当前共 ${this._specs.length} 个）。`);
    }
    try {
      // REG-1：所有工具（含 tool_use 转调后的最终工具）经过同一执行治理入口。
      // 主人交互保持原行为；自主任务的降权、去 force、额度与审计都在调用前由宿主层决定。
      if (this.governor && typeof this.governor.invoke === 'function') {
        return await this.governor.invoke(name, args || {}, ctx || {}, (cleanArgs, scopedCtx) => fn(cleanArgs, scopedCtx));
      }
      return await fn(args || {}, ctx);
    } catch (err) {
      const msg = String(err?.message ?? err);
      const spec = this._specs.find((s) => s.name === name);
      if (spec && /未知|缺少|需要/.test(msg)) {
        const hint = spec.actions?.length
          ? `\n[自纠提示] 可用 action: ${spec.actions.join(', ')}${spec.example ? ` | 示例参数: ${spec.example}` : ''}`
          : '';
        const hinted = new Error(msg + hint);
        // 保留原错误码（例如 office_dependency_missing），上层才能按类型处理；提示仍附加给模型。
        if (err && typeof err === 'object') { if (err.code !== undefined) hinted.code = err.code; hinted.cause = err; }
        throw hinted;
      }
      throw err;
    }
  }
}
