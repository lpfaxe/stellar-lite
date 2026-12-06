import { getHelpText, helpTopicsOverview } from './help.js';

const TOOL_SPECS = [
  {
    name: 'tool_help',
    overview: `tool_help: 按需查询任意工具的参数、动作清单与使用规则（专题：${helpTopicsOverview()}）。`,
    description: '按需查询任一领域工具的详细动作名、参数与约束规则（list 返回目录，或传 topic）。',
    actions: ['list', 'qq', 'bili', 'qzone', 'memory', 'notepad', 'media', 'web', 'town', 'rss'],
    example: '{"topic":"bili"}',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'qq / bili / qzone / memory / notepad / media / web / town / rss / list' },
      },
    },
  },
  {
    name: 'qq',
    overview: 'qq: QQ 消息收发（7:3 交错回复、表情+已读+收尾）、看图/读文档附件(.xlsx/.docx/.pdf)/拆转发、表情包收藏查看、通讯录待办。',
    description: 'QQ 与二代仿真工具网关。常用 action: send, reply_and_finish, snapshot, unread, detail, images, read_file, send_image, wait, mark_read, close, wake_config, active_members, forward, poke, stickers_list, sticker_image, sticker_send, sticker_collect, slang_query, slang_submit, contacts, ask_owner, todo, list_groups, status。',
    actions: ['send', 'reply_and_finish', 'snapshot', 'unread', 'detail', 'images', 'read_file', 'send_image', 'wait', 'mark_read', 'close', 'wake_config', 'active_members', 'forward', 'poke', 'stickers_list', 'sticker_image', 'sticker_send', 'sticker_collect', 'slang_query', 'slang_submit', 'contacts', 'ask_owner', 'todo', 'list_groups', 'status'],
    example: '{"action":"reply_and_finish","key":"private:123","token":"<令牌>","messages":["看到了"]}',
    firstUseNotice: '【QQ 首用提醒】文本输出不会发给对方，必须调 reply_and_finish 或 send；约7成用1条一句说完，3成有转折补充再发2条，私聊回最新一句不传 replyToMessageId；看图用 images(messageId)，收表情可直接传 messageId 给 sticker_collect，读表格/文档调 read_file(messageId)。',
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
        filePath: { type: 'string' },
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
        config: { type: 'object' },
        summary: { type: 'string' },
        nextOpening: { type: 'string' },
        targetUserId: { type: 'string' },
        stickerId: { type: 'string' },
        query: { type: 'string' },
        term: { type: 'string' },
        context: { type: 'string' },
        question: { type: 'string' },
        actionMode: { type: 'string' },
        id: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili',
    overview: 'bili: B站完整无 shell 工具（搜视频/推荐/前沿选题/看视频详情与字幕检索/评论互动/动态/记分/收藏三连/私信弹幕/分享到QQ/日报日记）。',
    description: 'B站平台工具网关（进程内直连，无 shell）。读 action: status, feed, focus, debrief, subtitles, find, link, search, comments, comment_digest, likes, watch_history, my, dynamic_list, fish_guard；写 action（需 go:true 真实发送）: score, comment_post, comment_del, dynamic_post, daily_dynamic, share_dynamic, share_to_qq, fav, triple, dm, danmaku, diary, report。',
    actions: ['status', 'feed', 'focus', 'debrief', 'subtitles', 'find', 'link', 'search', 'comments', 'comment_digest', 'likes', 'watch_history', 'my', 'dynamic_list', 'fish_guard', 'score', 'comment_post', 'comment_del', 'dynamic_post', 'daily_dynamic', 'share_dynamic', 'share_to_qq', 'fav', 'triple', 'dm', 'danmaku', 'diary', 'report'],
    example: '{"action":"find","bvid":"BV1xx411c7mD","query":"核心架构"}',
    firstUseNotice: '【B站首用提醒】仅在主人明确要求时执行写操作（评论/动态/收藏/三连/私信/弹幕），写操作默认演练（dryRun），确认后再传 go: true 执行；严禁在公开评论或动态里出现主人或自己的真实号码。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        bvid: { type: 'string' },
        url: { type: 'string' },
        query: { type: 'string' },
        atSec: { type: 'number' },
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
        socialToken: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'qzone',
    overview: 'qzone: QQ 空间资料/自己与好友动态查看、图文详情、演练与发布删改说说、点赞/评论互动。',
    description: 'QQ 空间真实工具。action: profile, list, feeds, public_feeds, detail, card, post, delete, react。写操作需传 go: true。',
    actions: ['profile', 'list', 'feeds', 'public_feeds', 'detail', 'card', 'post', 'delete', 'react'],
    example: '{"action":"post","text":"今日天气不错","right":4,"go":false}',
    firstUseNotice: '【空间首用提醒】不主动发说说或评论点赞，仅在主人明确要求时执行，无每日条数限制；仅允许使用合法媒体目录图片，对外文字受隐私闸保护。',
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
        type: { type: 'string' },
        cid: { type: 'string' },
        cuin: { type: 'string' },
        time: { type: 'number' },
        withImages: { type: 'boolean' },
        go: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory',
    overview: 'memory: SQLite 分层记忆库（五区/主体页/情景与原话/人物事实/侧写/见闻/话题原文按需检索）及当日全端收件箱读写。',
    description: '记忆库与当日收件箱网关。action: regions, catalog, search, read_topic, promote_topic, pages, read_page, save_page, scenes, read_scene, save_scene, facts_list, fact_save, fact_delete, profiles, profile_save, zone_notes, inbox, inbox_ack, inbox_stats。',
    actions: ['regions', 'catalog', 'search', 'read_topic', 'promote_topic', 'pages', 'read_page', 'save_page', 'scenes', 'read_scene', 'save_scene', 'facts_list', 'fact_save', 'fact_delete', 'profiles', 'profile_save', 'zone_notes', 'inbox', 'inbox_ack', 'inbox_stats'],
    example: '{"action":"search","query":"杭州"}',
    firstUseNotice: '【记忆首用提醒】群聊严禁泄漏 private/secret 事实、页与情景；只在自然相关或确实需要核对时查历史。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        query: { type: 'string' },
        topicId: { type: 'string' },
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
    overview: 'notepad: 主人专用长文本记事本（流程/模板/设定，默认不占上下文，仅主人私聊可用）。',
    description: '主人长记事本。action: list, search, read, save, update, delete。',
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
    name: 'media',
    overview: 'media: 文件柜列表/读写、万能文档解析(xlsx/docx/pptx/pdf/csv/txt)、数学/思维导图绘图、抖音解析、网页找图、图片夹（存图/看用量/删图）与 Vlog 队列。',
    description: '媒体、文档与文件柜工具。action: files_list, files_read, files_save, doc_read, pdf_read, diagram_function, diagram_curve, diagram_mindmap, webimg_search, webimg_list, image_list, image_save, image_delete, douyin_read, vlog_status。',
    actions: ['files_list', 'files_read', 'files_save', 'doc_read', 'pdf_read', 'diagram_function', 'diagram_curve', 'diagram_mindmap', 'webimg_search', 'webimg_list', 'image_list', 'image_save', 'image_delete', 'douyin_read', 'vlog_status'],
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
        maxChars: { type: 'number' },
        maxPages: { type: 'number' },
        maxRows: { type: 'number' },
        functions: { type: 'array', items: { type: 'object' } },
        curves: { type: 'array', items: { type: 'object' } },
        tree: { type: 'object' },
        n: { type: 'number' },
        download: { type: 'boolean' },
        base64: { type: 'string' },
        mediaType: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'web',
    overview: 'web: 安全公网关键词搜索与网页正文抓取（SSRF 与内网地址硬拦截）。',
    description: '公网信息检索。action: search, fetch。',
    actions: ['search', 'fetch'],
    example: '{"action":"search","query":"DeepSeek V3"}',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        query: { type: 'string' },
        url: { type: 'string' },
        limit: { type: 'number' },
        maxChars: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'town',
    overview: 'town: 鱼缸小镇（默认关闭）。status 看在线与桥接；bonds/lobby/record/receipts/social/week/room/album/events/visits/jingyu/look 只读；act/play/visit/goto/photo/song/social_do/jingyu_do/phone_send/agency/bless/card 真正提交并花钱；建模与画廊要主聊天里的 fishbowl_* 工具。',
    description: '鱼缸小镇工具（真实接口）。action: status, bonds, lobby, record, receipts, social, week, room, album, events, visits, visit_lines, jingyu, look, isle_static, act, play, visit, goto, signup_cancel, photo, song, social_do, jingyu_do, phone_send, agency, bless, consent, card, photo_rate, look_update；别名 snapshot→status、recall→visits。查任何资料都用 look 且必须带 topic（不带 = 我的）；topic 只能是：我的/地/楼/铺位/店/订单/缺的/统计/镇规/怎么做/我的店/价/地图/样子/田/镇民/住宿/玩的/估价/流水；看玩法与牌桌/游戏店用 topic="玩的"；问某个动作怎么写用 topic="怎么做" 加 verb；再看某条地/店/楼用 spot 或 near；账目用 topic="我的" 加 more={"panel":"流水"}。',
    actions: ['status', 'bonds', 'lobby', 'record', 'receipts', 'social', 'week', 'room', 'album', 'events', 'visits', 'visit_lines', 'jingyu', 'look', 'isle_static', 'act', 'play', 'visit', 'goto', 'signup_cancel', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'consent', 'card', 'photo_rate', 'look_update'],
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
  {
    name: 'rss',
    overview: 'rss: 前沿技术博客/GitHub Releases 等 RSS/Atom 订阅管理与新内容拉取（带 GUID 去重与公网校验）。',
    description: 'RSS/Atom 订阅聚合工具。action: list_feeds, add_feed, remove_feed, fetch, digest。',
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
];

export class ToolRegistry {
  constructor({ getConfig, handlers = {} }) {
    this.getConfig = getConfig;
    this.handlers = handlers;
  }

  specs() {
    return TOOL_SPECS;
  }

  /**
   * 为保证模型 KV-Cache 前缀绝对稳定，始终返回固定长度的 9 个统一网关工具 Schema；
   * 若某工具在配置里被关闭，也在 overview 与执行期拦截说明，避免增删工具名击穿缓存。
   */
  openAiTools() {
    return TOOL_SPECS.map((s) => ({
      type: 'function',
      function: {
        name: s.name,
        description: s.description,
        parameters: s.parameters,
      },
    }));
  }

  overviewText() {
    const enabled = this.getConfig()?.tools?.enabled || {};
    return TOOL_SPECS.map((s) => {
      const off = enabled[s.name] === false ? ' [已停用]' : '';
      return `- ${s.overview}${off}`;
    }).join('\n');
  }

  firstUseNotice(name) {
    return TOOL_SPECS.find((s) => s.name === name)?.firstUseNotice || '';
  }

  async execute(name, args = {}, ctx = {}) {
    if (name === 'tool_help') {
      return getHelpText(args?.topic);
    }
    const enabled = this.getConfig()?.tools?.enabled || {};
    if (enabled[name] === false) {
      throw new Error(`工具「${name}」已在控制台配置中停用`);
    }
    const fn = this.handlers[name];
    if (typeof fn !== 'function') {
      throw new Error(`未注册的工具：${name}。可选工具：${TOOL_SPECS.map((s) => s.name).join(', ')}`);
    }
    try {
      return await fn(args || {}, ctx);
    } catch (err) {
      const msg = String(err?.message ?? err);
      const spec = TOOL_SPECS.find((s) => s.name === name);
      if (spec && /未知|缺少|需要/.test(msg)) {
        const hint = spec.actions?.length
          ? `\n[自纠提示] 可用 action: ${spec.actions.join(', ')}${spec.example ? ` | 示例参数: ${spec.example}` : ''}`
          : '';
        throw new Error(msg + hint);
      }
      throw err;
    }
  }
}
