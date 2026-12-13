import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

export async function renderChannels(host, { refreshStatusBar }) {
  const [caps, qq, qqLogin, stickersRes, bili, qzone, files, rss] = await Promise.all([
    api.get('/api/capabilities'),
    api.get('/api/qq/summary'),
    api.get('/api/qq/login/status'),
    api.get('/api/qq/stickers').catch(() => ({ stickers: [] })),
    api.get('/api/bili/summary'),
    api.get('/api/qzone/summary'),
    api.get('/api/media/files'),
    api.get('/api/rss/summary'),
  ]);

  const ql = qqLogin.login || {};
  const qws = qqLogin.ws || {};
  const qcfg = qqLogin.config || {};
  const qweb = qqLogin.webui || {};
  const stickers = stickersRes.stickers || [];
  const qqStateBadge = !qcfg.snowlumaEnabled
    ? { cls: '', text: '未启用' }
    : (ql.loggedIn && qws.connected)
      ? { cls: 'static', text: '已登录在线' }
      : (ql.loggedIn || qws.connected)
        ? { cls: 'dynamic', text: ql.loggedIn ? 'HTTP 已登 · WS 待连' : 'WS 在连 · HTTP 待核' }
        : { cls: '', text: '未登录 / 离线' };

  const capList = [
    ['todo', '待办提醒'],
    ['askOwner', '替人问主人'],
    ['shareToFriends', '主动分享到QQ'],
    ['qzoneReact', '空间互动点赞评论'],
    ['dynamics', 'B站发动态'],
    ['report', 'B站看后日报'],
    ['share', 'B站视频分享'],
    ['fishGuard', '鱼群保护'],
    ['listenComment', '评论区倾听'],
  ];

  host.innerHTML = `
    <section class="card">
      <div class="card-head">
        <div>
          <h3>能力、自主任务与限额策略（开发者防误触锁）</h3>
          <small class="muted">默认处于锁定浏览态，点击右侧解锁后才可调整开关</small>
        </div>
        <div class="row">
          <button id="capUnlockBtn" class="btn ghost sm" type="button">解锁编辑开关</button>
          <button id="capCancelBtn" class="btn ghost sm" type="button" hidden>取消</button>
          <button id="saveCaps" class="btn sm" type="button" hidden>保存全部策略与开关</button>
        </div>
      </div>
      <div id="capLockBanner" class="lock-bar">
        <span>当前处于<b>只读保护状态</b>，滑动页面不会误改任何开关。</span>
      </div>
      <div id="capSwitchBody" class="switchboard-locked">
      <div class="grid-3" style="margin-bottom:12px">
        <label class="switch-row"><span>启用 QQ 通道</span><input type="checkbox" id="swQq" ${caps.qqEnabled ? 'checked' : ''}></label>
        <label class="switch-row"><span>启用 B站工具通道</span><input type="checkbox" id="swBili" ${caps.biliEnabled ? 'checked' : ''}></label>
        <label class="switch-row"><span>启用 QQ 空间</span><input type="checkbox" id="swQzone" ${caps.qzoneEnabled ? 'checked' : ''}></label>
        <label class="switch-row"><span>启用鱼缸小镇（可选）</span><input type="checkbox" id="swTown" ${caps.townEnabled ? 'checked' : ''}></label>
        ${capList.map(([k, label]) => `
          <label class="switch-row">
            <span>${esc(label)}</span>
            <input type="checkbox" class="js-cap" data-key="${esc(k)}" ${caps.capabilities?.[k] !== false ? 'checked' : ''}>
          </label>`).join('')}
      </div>
      <div class="grid-3" style="padding-top:10px;border-top:1px solid var(--border)">
        <label class="switch-row"><span>允许主动巡航总闸（关闭=纯被动按需）</span><input type="checkbox" id="polProactive" ${caps.proactive?.enabled === true ? 'checked' : ''}></label>
        <label class="switch-row"><span>B站定时生物钟</span><input type="checkbox" id="polBiliNight" ${caps.biliNight?.enabled === true ? 'checked' : ''}></label>
        <label class="switch-row"><span>B站定时每日三连</span><input type="checkbox" id="polBiliTriple" ${caps.biliTriple?.enabled === true ? 'checked' : ''}></label>
        <label class="switch-row"><span>RSS 自动定时拉取</span><input type="checkbox" id="polRssAuto" ${caps.rss?.autoPoll === true ? 'checked' : ''}></label>
        <label class="switch-row"><span>RSS 新条自动通知主人</span><input type="checkbox" id="polRssNotify" ${caps.rss?.autoNotify === true ? 'checked' : ''}></label>
        <label class="switch-row"><span>记忆后台切分 &amp; 做梦整理</span><input type="checkbox" id="polMemWorker" ${caps.memory?.worker !== false ? 'checked' : ''}></label>
      </div>
      <div class="grid-2" style="margin-top:10px">
        <div class="field-stack"><label>QQ 空间每日说说上限（0 = 不限条数）</label><input id="polQzLimit" type="number" min="0" value="${esc(caps.qzone?.dailyLimit ?? 0)}"></div>
        <div class="field-stack"><label>群聊随机插话概率（0 = 绝不随机插话，0~1）</label><input id="polQqProb" type="number" step="0.01" min="0" max="1" value="${esc(caps.qqWake?.probability ?? 0)}"></div>
      </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>QQ 账号登录与实时状态（SnowLuma）</h3>
          <span class="tag ${qqStateBadge.cls}">${esc(qqStateBadge.text)}</span>
        </div>
        <p class="muted" style="margin-bottom:6px">
          当前账号：<b>${ql.uin ? `${esc(ql.nickname || qcfg.selfName || 'Cetus')}（${esc(ql.uin)}）` : '未检测到在线 QQ'}</b>
          ${qcfg.targetUin ? ` · 绑定目标：${esc(qcfg.targetUin)}` : ''}
        </p>
        <p class="muted" style="margin-bottom:10px">
          OneBot HTTP：${ql.online ? '在线' : '离线'}（${esc(qcfg.httpUrl || '—')}） ·
          WS：${qws.connected ? '已连接' : '未连接'}（${esc(qcfg.wsUrl || '—')}） ·
          上次心跳：${qws.lastHeartbeatAt ? fmtTime(qws.lastHeartbeatAt) : '暂无'} ·
          白名单：${qcfg.allowAllWhenEmpty ? '宽松模式' : `仅允许 ${esc((qcfg.allowPrivates || []).join(',') || qcfg.ownerQQ || '主人')}`}
        </p>
        <div class="row" style="margin-bottom:10px">
          <button id="qqLaunchWindow" class="btn sm">${qcfg.qqExeFound ? '打开 QQ 扫码登录窗口' : '尝试拉起 QQ 登录'}</button>
          <button id="qqRefreshLogin" class="btn ghost sm">刷新登录状态</button>
          <button id="qqReconnectWs" class="btn ghost sm">重连 WS</button>
          <button id="qqWatchStop" class="btn ghost sm" hidden>停止轮询</button>
          <a href="${esc(qcfg.webuiUrl || 'http://127.0.0.1:5099')}" target="_blank" rel="noopener" class="btn ghost sm" style="text-decoration:none">打开 SnowLuma</a>
          <span class="muted" id="qqLoginWatchMsg"></span>
        </div>
        <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
          <div class="row" style="justify-content:space-between;margin-bottom:8px">
            <span class="muted">SnowLuma 进程与注入管理（${qweb.webuiUp ? esc(qweb.webuiUrl || '5099') : '控制台离线'}）</span>
            ${qweb.ok && qcfg.targetUin ? `<button id="qqSyncPorts" class="btn ghost sm">同步端口并热重载 (${esc(qcfg.targetUin)})</button>` : ''}
          </div>
          ${qweb.needsPassword ? `
            <div class="row" style="margin-bottom:8px">
              <input id="snowPassInput" type="password" placeholder="输入 SnowLuma WebUI 访问密码">
              <button id="snowPassSave" class="btn sm" style="flex-shrink:0">验证并绑定</button>
            </div>
          ` : `
            <div class="list" style="margin-bottom:8px">
              ${(qweb.processes || []).map((p) => `
                <div class="list-item">
                  <span>
                    <b>PID ${esc(p.pid)}</b> · ${p.uin ? `${esc(p.nickname || p.uin)}（${esc(p.uin)}）` : '待登录 QQ 窗口'}
                    <br><small class="muted">状态=${esc(p.status || 'unknown')} · ${p.loggedIn ? '已登录' : '未登录'} · ${p.injected ? '已注入' : '未注入'}</small>
                  </span>
                  <div class="row">
                    ${p.injected
                      ? `<button class="btn ghost sm js-qq-unload" data-pid="${esc(p.pid)}">卸载</button>`
                      : `<button class="btn sm js-qq-load" data-pid="${esc(p.pid)}">加载注入</button>`}
                  </div>
                </div>`).join('') || `<p class="muted">${esc(qweb.error || 'SnowLuma 暂未检测到 QQ 进程')}</p>`}
            </div>
          `}
        </div>
        <details style="margin-top:8px">
          <summary class="muted" style="cursor:pointer">展开连接端点、目标 QQ 与白名单配置</summary>
          <div class="grid-2" style="margin-top:10px">
            <div class="field-stack"><label>绑定目标 QQ 号</label><input id="qqTargetUin" value="${esc(qcfg.targetUin || '')}"></div>
            <div class="field-stack"><label>主人 QQ 号</label><input id="qqOwnerUin" value="${esc(qcfg.ownerQQ || '')}"></div>
            <div class="field-stack"><label>OneBot HTTP 地址</label><input id="qqHttpUrl" value="${esc(qcfg.httpUrl || '')}"></div>
            <div class="field-stack"><label>OneBot WS 地址</label><input id="qqWsUrl" value="${esc(qcfg.wsUrl || '')}"></div>
            <div class="field-stack"><label>私聊白名单（逗号分隔）</label><input id="qqAllowPrivs" value="${esc((qcfg.allowPrivates || []).join(', '))}"></div>
            <div class="field-stack"><label>群聊白名单（逗号分隔）</label><input id="qqAllowGroups" value="${esc((qcfg.allowGroups || []).join(', '))}"></div>
          </div>
          <label class="switch-row" style="margin-bottom:10px">
            <span>白名单留空时允许所有人</span>
            <input type="checkbox" id="qqAllowAllEmpty" ${qcfg.allowAllWhenEmpty ? 'checked' : ''}>
          </label>
          <button id="qqSaveConnCfg" class="btn sm">保存 QQ 连接与白名单</button>
        </details>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>B站工具态与二维码登录</h3>
          <span class="tag">${bili.status?.loggedIn ? '已登录' : '只读模式'}</span>
        </div>
        <p class="muted">账号：${bili.status?.account ? `${esc(bili.status.account.name)}（mid ${esc(bili.status.account.mid)}）` : '未导入/未扫码 B站凭据'} · 今日已看 ${esc(bili.status?.watchedToday || 0)} 条</p>
        <div class="row" style="margin:8px 0 10px">
          <button id="biliQrStart" class="btn sm">手机 B站扫码登录</button>
          <button id="biliQrVerify" class="btn ghost sm">核查登录态</button>
          <button id="biliQrCancel" class="btn ghost sm" hidden>取消扫码</button>
          <span class="muted" id="biliQrStatus"></span>
        </div>
        <div id="biliQrBox" hidden style="margin-bottom:10px">
          <img id="biliQrImg" alt="B站登录二维码" style="width:168px;height:168px;border-radius:10px;border:1px solid var(--border);background:#fff;padding:4px">
        </div>
        <div class="list">
          ${(bili.watchHistory || []).slice(0, 6).map((w) => `
            <div class="list-item">
              <span><b>${esc(w.title || w.bvid)}</b><br><small class="muted">${esc(w.author || '')} · ${esc(w.bvid)}</small></span>
              <span class="tag">${esc(w.day)}</span>
            </div>`).join('') || '<p class="muted">暂无近期 B站观看记录</p>'}
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>QQ 手动发消息、会话与待办</h3><span class="muted">表情 ${esc(qq.stickersCount)} · 黑话 ${esc(qq.slangCount)}</span></div>
        <div class="row" style="margin-bottom:10px">
          <input id="qqSendKey" placeholder="会话 key（如 private:${esc(qcfg.ownerQQ || '123456')}）" value="${qcfg.ownerQQ ? `private:${esc(qcfg.ownerQQ)}` : ''}" style="max-width:190px">
          <input id="qqSendMsg" placeholder="通过 Cetus 发送一条 QQ 消息">
          <button id="qqSendBtn" class="btn sm" style="flex-shrink:0">发送</button>
        </div>
        <div class="list" style="margin-bottom:12px">
          ${(qq.conversations || []).slice(0, 8).map((c) => `
            <div class="list-item">
              <span><b>${esc(c.key)}</b><br><small class="muted">seq=${esc(c.readThroughSeq)} · 模式=${esc(c.mode)} · 未读=${esc(c.unread)}</small></span>
              <div class="row">
                <button class="btn ghost sm js-sess-mode" data-key="${esc(c.key)}" data-mode="${c.mode === 'active' ? 'sleep' : 'active'}">切为 ${c.mode === 'active' ? 'sleep' : 'active'}</button>
                ${c.unread > 0 ? `<button class="btn ghost sm js-sess-read" data-key="${esc(c.key)}">清未读</button>` : ''}
              </div>
            </div>`).join('') || '<p class="muted">暂无 QQ 会话状态</p>'}
        </div>
        <div class="row" style="margin-bottom:8px;flex-wrap:wrap">
          <input id="todoText" placeholder="新增待办事项" style="flex:2;min-width:140px">
          <input id="todoDueAt" placeholder="提醒时间（可选，如 明天 09:00）" style="flex:1;min-width:150px">
          <button id="todoAdd" class="btn sm" style="flex-shrink:0">添加待办</button>
        </div>
        <div class="list">
          ${(qq.todos || []).slice(0, 8).map((t) => `
            <div class="list-item">
              <span>${esc(t.text)} <small class="muted">(${esc(t.status)}${t.dueLabel || t.dueAt ? ` · ${esc(t.dueLabel || t.dueAt)}` : ''})</small></span>
              <div class="row">
                ${t.status === 'pending' || t.status === 'reminded' ? `<button class="btn ghost sm js-todo-done" data-id="${esc(t.id)}">完成</button><button class="btn ghost sm js-todo-cancel" data-id="${esc(t.id)}">取消</button>` : `<span class="tag">${t.status === 'cancelled' ? '已取消' : '已完成'}</span>`}
              </div>
            </div>`).join('')}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>QQ 通讯录与表情包库</h3>
          <button id="ctSync" class="btn ghost sm">一键同步通讯录</button>
        </div>
        <p class="muted" style="margin:0 0 8px">${qq.whitelist?.allowAllWhenEmpty ? '白名单为空时全部放行' : '私聊/群聊白名单为空时，默认仅放行主人私聊，不响应该群聊'}；开关立即生效。</p>
        <div class="row" style="margin-bottom:8px">
          <input id="ctUin" placeholder="QQ 号" style="max-width:120px">
          <input id="ctName" placeholder="称呼/备注" style="max-width:120px">
          <input id="ctRel" placeholder="关系（好友/同学）" value="好友" style="max-width:110px">
          <button id="ctAdd" class="btn sm" style="flex-shrink:0">保存联系人</button>
        </div>
        <div class="list" style="margin-bottom:12px">
          ${(qq.contacts || []).map((c) => {
            const uin = String(c.uin);
            const allowed = (qq.whitelist?.allowPrivates || []).map(String).includes(uin);
            const isOwner = uin === String(qq.whitelist?.ownerQQ || '');
            return `
            <div class="list-item">
              <span><b>${esc(c.name || c.uin)}</b> (${esc(c.uin)}) <small class="muted">${esc(c.relation || '')}</small></span>
              <span class="row" style="gap:6px;flex-shrink:0">
                ${isOwner
                  ? '<span class="tag">主人 · 始终放行</span>'
                  : `<button class="btn ${allowed ? '' : 'ghost'} sm js-ct-wl" data-uin="${esc(c.uin)}" data-enabled="${allowed ? 'true' : 'false'}">${allowed ? '白名单 · 开' : '白名单 · 关'}</button>`}
                <button class="btn danger sm js-ct-del" data-uin="${esc(c.uin)}">删除</button>
              </span>
            </div>`;
          }).join('') || '<p class="muted">通讯录为空，点右上角「一键同步通讯录」从 QQ 拉取好友与群聊</p>'}
        </div>
        <h4 style="margin:6px 0">QQ 群聊（${esc((qq.groups || []).length)}）</h4>
        <div class="row" style="margin-bottom:8px">
          <input id="gpId" placeholder="QQ 群号" style="max-width:120px">
          <input id="gpName" placeholder="群名称" style="max-width:130px">
          <input id="gpRel" placeholder="分组/备注" value="群聊" style="max-width:100px">
          <button id="gpAdd" class="btn sm" style="flex-shrink:0">保存群聊</button>
        </div>
        <div class="list" style="margin-bottom:12px">
          ${(qq.groups || []).map((g) => {
            const gid = String(g.groupId || '');
            const allowed = (qq.whitelist?.allowGroups || []).map(String).includes(gid);
            return `
            <div class="list-item">
              <span><b>${esc(g.name || gid)}</b> (${esc(gid)}) <small class="muted">${g.memberCount ? `${esc(g.memberCount)}人 · ` : ''}${esc(g.relation || '群聊')}</small></span>
              <span class="row" style="gap:6px;flex-shrink:0">
                <button class="btn ${allowed ? '' : 'ghost'} sm js-gp-wl" data-gid="${esc(gid)}" data-enabled="${allowed ? 'true' : 'false'}">${allowed ? '群白名单 · 开' : '群白名单 · 关'}</button>
                <button class="btn danger sm js-gp-del" data-gid="${esc(gid)}">删除</button>
              </span>
            </div>`;
          }).join('') || '<p class="muted">暂无同步群聊，点右上角「一键同步通讯录」拉取</p>'}
        </div>
        <h4 style="margin:6px 0">收藏表情（${esc(stickers.length)}）</h4>
        <div class="list">
          ${stickers.slice(0, 10).map((s) => `
            <div class="list-item">
              <span><b>${esc(s.id)}</b> ${esc(s.remark || s.emotion || '表情')} <small class="muted">${esc(s.content || '')}</small></span>
              <button class="btn danger sm js-stk-del" data-id="${esc(s.id)}">删除</button>
            </div>`).join('') || '<p class="muted">暂无收藏表情</p>'}
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>QQ 空间说说管理（不限每日条数）</h3>
          <button id="qzLiveFetch" class="btn ghost sm">读取实时空间</button>
        </div>
        <div class="field-stack">
          <textarea id="qzText" rows="3" placeholder="手动写一条说说正文"></textarea>
        </div>
        <div class="row" style="margin-bottom:12px">
          <select id="qzRight" style="width:auto">
            <option value="4">好友可见</option>
            <option value="1">所有人可见</option>
            <option value="64">仅自己可见</option>
          </select>
          <button id="qzDry" class="btn ghost sm">演练校验</button>
          <button id="qzGo" class="btn sm">立即发布说说</button>
        </div>
        <div id="qzListBox" class="list">
          ${(qzone.posts || []).slice(0, 8).map((p) => `
            <div class="list-item">
              <span>${esc(p.text)}<br><small class="muted">${fmtTime(p.at)}${p.tid ? ' · tid=' + esc(p.tid) : ''}</small></span>
              ${p.tid ? `<button class="btn danger sm js-qz-del" data-tid="${esc(p.tid)}">删除</button>` : ''}
            </div>`).join('') || '<p class="muted">暂无说说记录</p>'}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>主人文件柜（在线预览 / 原地编辑）</h3><span class="muted">防穿越 / 禁读索引</span></div>
        <div class="row" style="margin-bottom:8px">
          <input id="cabName" placeholder="文件名（如 note.txt）" style="max-width:190px">
          <label class="row" style="gap:4px;font-size:12px"><input type="checkbox" id="cabOverwrite" style="width:auto"> 覆盖同名</label>
          <button id="cabSave" class="btn sm" style="flex-shrink:0">保存</button>
        </div>
        <textarea id="cabText" rows="4" placeholder="文件内容（点击下方文件名可加载编辑）" style="margin-bottom:10px"></textarea>
        <div class="list">
          ${(files.files || []).slice(0, 12).map((f) => `
            <div class="list-item">
              <span><b>${esc(f.name)}</b> <small class="muted">${fmtBytes(f.bytes)}</small></span>
              <div class="row">
                <button class="btn ghost sm js-cab-read" data-name="${esc(f.name)}">预览编辑</button>
                <button class="btn danger sm js-cab-del" data-name="${esc(f.name)}">删除</button>
              </div>
            </div>`).join('') || '<p class="muted">文件柜为空</p>'}
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>RSS 前沿订阅聚合（0 token 拉取 + GUID 去重）</h3>
        <button id="rssFetchNow" class="btn ghost sm">立即拉取更新</button>
      </div>
      <div class="row" style="margin-bottom:10px">
        <input id="rssUrl" placeholder="订阅源 XML 地址（https://...）">
        <input id="rssName" placeholder="显示名称（如 DeepSeek Blog）" style="max-width:200px">
        <button id="rssAddBtn" class="btn sm" style="flex-shrink:0">添加订阅</button>
      </div>
      <div class="grid-2">
        <div class="list">
          ${(rss.feeds || []).map((f) => `
            <div class="list-item">
              <span><b>${esc(f.name)}</b><br><small class="muted">${esc(f.url)}</small></span>
              <button class="btn danger sm js-rss-del" data-id="${esc(f.id)}">移除</button>
            </div>`).join('') || '<p class="muted">暂无订阅源</p>'}
        </div>
        <div class="list">
          ${(rss.items || []).slice(0, 6).map((it) => `
            <div class="list-item">
              <span><b>${esc(it.title)}</b><br><small class="muted">${esc(it.feedName)} · ${esc(it.pubDate || '')}</small></span>
            </div>`).join('') || '<p class="muted">暂无抓取条目</p>'}
        </div>
      </div>
    </section>
  `;

  const capBody = document.getElementById('capSwitchBody');
  const capBanner = document.getElementById('capLockBanner');
  const capUnlockBtn = document.getElementById('capUnlockBtn');
  const capCancelBtn = document.getElementById('capCancelBtn');
  const saveCapsBtn = document.getElementById('saveCaps');

  capUnlockBtn?.addEventListener('click', () => {
    capBody?.classList.remove('switchboard-locked');
    if (capBanner) capBanner.innerHTML = '<span><b>编辑已解锁</b>：修改完成后请点右侧保存，或点取消还原。</span>';
    if (capUnlockBtn) capUnlockBtn.hidden = true;
    if (capCancelBtn) capCancelBtn.hidden = false;
    if (saveCapsBtn) saveCapsBtn.hidden = false;
  });

  capCancelBtn?.addEventListener('click', () => renderChannels(host, { refreshStatusBar }));

  saveCapsBtn?.addEventListener('click', async () => {
    const capabilities = {};
    host.querySelectorAll('.js-cap').forEach((el) => { capabilities[el.dataset.key] = el.checked; });
    try {
      await api.post('/api/capabilities', {
        capabilities,
        proactive: { enabled: document.getElementById('polProactive').checked },
        qq: {
          enabled: document.getElementById('swQq').checked,
          wake: { probability: Math.max(0, Math.min(1, Number(document.getElementById('polQqProb').value) || 0)) },
        },
        bili: {
          enabled: document.getElementById('swBili').checked,
          night: { enabled: document.getElementById('polBiliNight').checked },
          triple: { enabled: document.getElementById('polBiliTriple').checked },
        },
        qzone: {
          enabled: document.getElementById('swQzone').checked,
          dailyLimit: Math.max(0, Number(document.getElementById('polQzLimit').value) || 0),
        },
        town: { enabled: document.getElementById('swTown').checked },
        rss: {
          autoPoll: document.getElementById('polRssAuto').checked,
          autoNotify: document.getElementById('polRssNotify').checked,
        },
        memory: {
          worker: document.getElementById('polMemWorker').checked,
        },
      });
      toast('全部通道、自主策略与限额配置已保存');
      await refreshStatusBar();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('qqSendBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/send-manual', {
        key: document.getElementById('qqSendKey').value.trim(),
        text: document.getElementById('qqSendMsg').value.trim(),
      });
      document.getElementById('qqSendMsg').value = '';
      toast('QQ 消息已发出');
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-sess-mode').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/session-mode', { key: btn.dataset.key, mode: btn.dataset.mode });
      toast(`已切换 ${btn.dataset.key} 为 ${btn.dataset.mode}`);
      await renderChannels(host, { refreshStatusBar });
    });
  });

  host.querySelectorAll('.js-sess-read').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/session-mode', { key: btn.dataset.key, clearUnread: true });
      toast(`已清空 ${btn.dataset.key} 未读`);
      await renderChannels(host, { refreshStatusBar });
    });
  });

  document.getElementById('ctAdd')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/contacts', {
        uin: document.getElementById('ctUin').value.trim(),
        name: document.getElementById('ctName').value.trim(),
        relation: document.getElementById('ctRel').value.trim(),
      });
      toast('联系人已保存');
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ctSync')?.addEventListener('click', async () => {
    const btn = document.getElementById('ctSync');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '同步中…';
    try {
      const r = await api.post('/api/qq/contacts/sync');
      toast(`通讯录已同步：好友 +${r.added}（共 ${r.total} 位），群聊 +${r.groupAdded || 0}（共 ${r.groupTotal || 0} 个）`);
      if (r.groupError) toast(`群聊列表同步失败：${r.groupError}`, true);
      await renderChannels(host, { refreshStatusBar });
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = '一键同步通讯录';
    }
  });

  document.getElementById('gpAdd')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/groups', {
        groupId: document.getElementById('gpId').value.trim(),
        name: document.getElementById('gpName').value.trim(),
        relation: document.getElementById('gpRel').value.trim(),
      });
      toast('群聊已保存');
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-gp-wl').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const groupId = btn.dataset.gid;
      const enabled = btn.dataset.enabled !== 'true';
      btn.disabled = true;
      try {
        await api.post('/api/qq/groups/whitelist', { groupId, enabled });
        toast(enabled ? `已把群 ${groupId} 加入白名单` : `已把群 ${groupId} 移出白名单`);
        await renderChannels(host, { refreshStatusBar });
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    });
  });

  host.querySelectorAll('.js-gp-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/groups/delete', { groupId: btn.dataset.gid });
      toast('群聊已删除');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  host.querySelectorAll('.js-ct-wl').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uin = btn.dataset.uin;
      const enabled = btn.dataset.enabled !== 'true';
      btn.disabled = true;
      try {
        await api.post('/api/qq/contacts/whitelist', { uin, enabled });
        toast(enabled ? `已把 ${uin} 加入白名单` : `已把 ${uin} 移出白名单`);
        await renderChannels(host, { refreshStatusBar });
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    });
  });

  host.querySelectorAll('.js-ct-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/contacts/delete', { uin: btn.dataset.uin });
      toast('联系人已删除');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  host.querySelectorAll('.js-stk-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/stickers/delete', { id: btn.dataset.id });
      toast('已删除收藏表情');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  document.getElementById('todoAdd')?.addEventListener('click', async () => {
    const text = document.getElementById('todoText').value.trim();
    const dueAt = document.getElementById('todoDueAt')?.value.trim() || '';
    if (!text) return;
    try {
      await api.post('/api/qq/todo-add', { text, dueAt });
      toast('已添加待办');
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-todo-done').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/todo-done', { id: btn.dataset.id });
      toast('待办已标为完成');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  host.querySelectorAll('.js-todo-cancel').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/qq/todo-cancel', { id: btn.dataset.id });
      toast('待办已取消');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  const postQz = async (go) => {
    try {
      const r = await api.post('/api/qzone/post', {
        text: document.getElementById('qzText').value,
        right: Number(document.getElementById('qzRight').value),
        go,
      });
      toast(go ? '说说已记录/发布' : `演练通过（unlimited=${r.preview?.unlimited}）`);
      if (go) await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  };
  document.getElementById('qzDry')?.addEventListener('click', () => postQz(false));
  document.getElementById('qzGo')?.addEventListener('click', () => postQz(true));

  document.getElementById('qzLiveFetch')?.addEventListener('click', async () => {
    try {
      const r = await api.get('/api/qzone/live?scope=mine&num=10');
      const list = r.items || [];
      document.getElementById('qzListBox').innerHTML = list.length
        ? list.map((p) => `<div class="list-item"><span>${esc(p.content || p.text || '')}<br><small class="muted">tid=${esc(p.tid || p.id || '')}</small></span>${p.tid ? `<button class="btn danger sm js-qz-del" data-tid="${esc(p.tid)}">删除</button>` : ''}</div>`).join('')
        : '<p class="muted">空间暂无说说</p>';
      toast(`实时拉取完成（共 ${list.length} 条）`);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-qz-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`确定删除说说 ${btn.dataset.tid}？`)) return;
      try {
        await api.post('/api/qzone/delete', { tid: btn.dataset.tid });
        toast('已删除说说');
        await renderChannels(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('cabSave')?.addEventListener('click', async () => {
    try {
      await api.post('/api/media/files', {
        name: document.getElementById('cabName').value,
        text: document.getElementById('cabText').value,
        overwrite: document.getElementById('cabOverwrite').checked,
      });
      toast('已存入文件柜');
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-cab-read').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/media/files/read?name=${encodeURIComponent(btn.dataset.name)}`);
        document.getElementById('cabName').value = r.name;
        document.getElementById('cabText').value = r.text || '';
        document.getElementById('cabOverwrite').checked = true;
        toast(`已加载 ${r.name}${r.truncated ? '（仅预览前 64KB）' : ''}`);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-cab-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/media/files/delete', { name: btn.dataset.name });
        toast('已删除文件');
        await renderChannels(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  });

  // QQ 扫码登录窗口、状态轮询与 SnowLuma 进程控制
  let qqWatchTimer = null;
  const qqWatchMsg = document.getElementById('qqLoginWatchMsg');
  const qqWatchStopBtn = document.getElementById('qqWatchStop');
  const stopQqWatch = () => {
    clearInterval(qqWatchTimer);
    qqWatchTimer = null;
    if (qqWatchStopBtn) qqWatchStopBtn.hidden = true;
  };

  document.getElementById('qqWatchStop')?.addEventListener('click', () => {
    stopQqWatch();
    if (qqWatchMsg) qqWatchMsg.textContent = '已停止轮询';
  });

  document.getElementById('qqLaunchWindow')?.addEventListener('click', async () => {
    try {
      stopQqWatch();
      const r = await api.post('/api/qq/login/launch-qq', {});
      toast(r.message || '已拉起 QQ 登录窗口');
      if (qqWatchMsg) qqWatchMsg.textContent = '请在弹出的 QQ 窗口扫码登录…';
      if (qqWatchStopBtn) qqWatchStopBtn.hidden = false;
      const startedAt = Date.now();
      qqWatchTimer = setInterval(async () => {
        if (Date.now() - startedAt > 120000) {
          stopQqWatch();
          if (qqWatchMsg) qqWatchMsg.textContent = '等待超时，若已扫码请点「刷新登录状态」';
          return;
        }
        try {
          const s = await api.get('/api/qq/login/status?fresh=1');
          if (s.login?.loggedIn) {
            stopQqWatch();
            toast(`QQ 已登录：${s.login.nickname || ''}（${s.login.uin}）`);
            await refreshStatusBar();
            await renderChannels(host, { refreshStatusBar });
          }
        } catch {}
      }, 3000);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('qqRefreshLogin')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/login/refresh', {});
      toast('已刷新 QQ 与 SnowLuma 登录态');
      await refreshStatusBar();
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('qqReconnectWs')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/login/reconnect', {});
      toast('已触发 OneBot WS 重连');
      setTimeout(() => { refreshStatusBar(); }, 1500);
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('snowPassSave')?.addEventListener('click', async () => {
    try {
      const password = document.getElementById('snowPassInput')?.value?.trim() || '';
      await api.post('/api/qq/login/webui-auth', { password });
      toast('SnowLuma 控制台验证成功并已绑定');
      await refreshStatusBar();
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('qqSyncPorts')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/login/sync-ports', {});
      toast('已同步 SnowLuma 端口并触发重连');
      await refreshStatusBar();
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-qq-load').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/qq/login/load', { pid: Number(btn.dataset.pid) });
        toast('已加载注入 QQ 进程');
        await refreshStatusBar();
        await renderChannels(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-qq-unload').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/qq/login/unload', { pid: Number(btn.dataset.pid) });
        toast('已卸载 QQ 进程注入');
        await refreshStatusBar();
        await renderChannels(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('qqSaveConnCfg')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/login/config', {
        targetUin: document.getElementById('qqTargetUin').value.trim(),
        ownerQQ: document.getElementById('qqOwnerUin').value.trim(),
        httpUrl: document.getElementById('qqHttpUrl').value.trim(),
        wsUrl: document.getElementById('qqWsUrl').value.trim(),
        allowPrivates: document.getElementById('qqAllowPrivs').value,
        allowGroups: document.getElementById('qqAllowGroups').value,
        allowAllWhenEmpty: document.getElementById('qqAllowAllEmpty').checked,
      });
      toast('QQ 连接与白名单配置已保存');
      await refreshStatusBar();
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  // B站扫码登录逻辑
  let qrTimer = null;
  let qrSessionId = '';
  const qrStatusEl = document.getElementById('biliQrStatus');
  const qrBoxEl = document.getElementById('biliQrBox');
  const qrImgEl = document.getElementById('biliQrImg');
  const qrCancelBtn = document.getElementById('biliQrCancel');

  const stopQrPolling = () => {
    clearInterval(qrTimer);
    qrTimer = null;
    if (qrCancelBtn) qrCancelBtn.hidden = true;
  };

  document.getElementById('biliQrVerify')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/bili/login/verify', {});
      toast(r.ok ? `已登录：${r.account?.name || r.account?.mid}` : (r.message || '未登录'));
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('biliQrStart')?.addEventListener('click', async () => {
    try {
      stopQrPolling();
      const r = await api.post('/api/bili/login/start', {});
      qrSessionId = r.sessionId;
      qrImgEl.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(r.svg);
      qrBoxEl.hidden = false;
      qrCancelBtn.hidden = false;
      qrStatusEl.textContent = '请打开 B站 App 扫码…';
      qrTimer = setInterval(async () => {
        try {
          const p = await api.get(`/api/bili/login/poll?sessionId=${encodeURIComponent(qrSessionId)}`);
          qrStatusEl.textContent = p.message || p.state || '';
          if (p.state === 'success') {
            stopQrPolling();
            qrBoxEl.hidden = true;
            toast(`扫码登录成功：${p.account?.name || p.account?.mid}`);
            await renderChannels(host, { refreshStatusBar });
          } else if (p.state === 'expired' || p.state === 'not_found') {
            stopQrPolling();
          }
        } catch {
          stopQrPolling();
        }
      }, 2000);
    } catch (err) { toast(err.message, true); }
  });

  qrCancelBtn?.addEventListener('click', async () => {
    stopQrPolling();
    if (qrSessionId) await api.post('/api/bili/login/cancel', { sessionId: qrSessionId }).catch(() => {});
    qrBoxEl.hidden = true;
    qrStatusEl.textContent = '已取消';
  });

  // RSS 订阅管理
  document.getElementById('rssAddBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/rss/add', {
        url: document.getElementById('rssUrl').value.trim(),
        name: document.getElementById('rssName').value.trim(),
      });
      toast('已添加 RSS 订阅源');
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-rss-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/rss/remove', { id: btn.dataset.id });
      toast('已移除订阅源');
      await renderChannels(host, { refreshStatusBar });
    });
  });

  document.getElementById('rssFetchNow')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/rss/fetch', {});
      toast(`拉取完成：发现 ${r.newCount} 条新内容`);
      await renderChannels(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });
}
