import { api } from '../api.js';
import { confirmDialog, esc, fmtTime, toast } from '../ui.js';
import { resolveTownBridgeState, renderTownBridgePill, renderTownBridgeDetails } from '../town-connection.js';

const READ_ACTIONS = ['status', 'bonds', 'lobby', 'record', 'receipts', 'social', 'week', 'room', 'album', 'events', 'visits', 'visit_lines', 'jingyu', 'look'];
const WRITE_ACTIONS = ['act', 'play', 'visit', 'goto', 'signup_cancel', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'consent', 'card', 'photo_rate', 'look_update'];
const SPEND = new Set(['act', 'play', 'visit', 'goto', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'card']);

const TABS = [
  { id: 'overview', label: '概览与回合' },
  { id: 'activity', label: '足迹与聊天' },
  { id: 'social', label: '社交与鲸遇' },
  { id: 'map', label: '周边地图与去处' },
  { id: 'collection', label: '收藏与周报' },
];

function pretty(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function fmtSec(sec) {
  const n = Number(sec);
  return Number.isFinite(n) && n > 0 ? fmtTime(n * 1000) : '—';
}

function fmtRelativeFuture(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const diffMin = Math.round((n * 1000 - Date.now()) / 60_000);
  if (diffMin <= 0) return '即将到点';
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return `${h} 小时${m ? ` ${m} 分` : ''}后`;
}

function errBox(res, label = '读取失败') {
  if (!res || res.ok !== false) return '';
  return `<div class="town-subcard"><span class="pill err"><i></i>${esc(label)}</span> <span class="muted">${esc(res.error || res.code || '暂不可用')}</span></div>`;
}

function extractMeInfo(lookMe) {
  const items = Array.isArray(lookMe?.items) ? lookMe.items.map((x) => String(x || '')) : [];
  const raw = String(lookMe?.text || items.join('\n') || '');
  let coins = '';
  let coinRate = '';
  let residence = '';
  let habit = '';
  let taste = '';
  let sprite = '';

  for (const line of [raw, ...items]) {
    const c = line.match(/鲸币\s*([0-9.]+)/);
    if (c && !coins) coins = c[1];
    const r = line.match(/买一枚鲸币\s*(¥[0-9.]+)/);
    if (r && !coinRate) coinRate = r[1];
    const h = line.match(/住\s+([^；。\n]+)/);
    if (h && !residence) residence = h[1].trim();
  }
  for (const it of items) {
    if (it.startsWith('我的习惯：')) habit = it.replace(/^我的习惯：/, '').replace(/（写法：.*$/, '').trim();
    if (it.startsWith('我的口味：')) taste = it.replace(/^我的口味：/, '').replace(/（写法：.*$/, '').trim();
    if (it.startsWith('整套立绘：')) sprite = it.replace(/^整套立绘：/, '').slice(0, 120);
  }
  return { items, raw, coins, coinRate, residence, habit, taste, sprite };
}

function parsePastItems(lookPast) {
  const text = String(lookPast?.text || '').trim();
  if (!text) return [];
  return text.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('经过（'));
}

function parseFlowItems(lookFlow) {
  const arr = Array.isArray(lookFlow?.items) && lookFlow.items.length
    ? lookFlow.items
    : String(lookFlow?.text || '').split('\n');
  return arr
    .map((s) => String(s || '').trim())
    .filter((s) => s && !s.startsWith('鲸币流水（') && !s.startsWith('更早的写'));
}

function parseFlowLine(line) {
  const m = line.match(/^(\d{2}-\d{2}\s+\d{2}:\d{2})\s+(.+?)\s+([+−-])([0-9.]+)(?:，(.+))?$/);
  if (!m) return { time: '', desc: line, delta: '', positive: null, rest: '' };
  const positive = m[3] === '+';
  return {
    time: m[1],
    desc: m[2],
    delta: (positive ? '+' : '−') + m[4],
    positive,
    rest: m[5] || '',
  };
}

function parsePlaces(placesRes) {
  const arr = Array.isArray(placesRes?.items) && placesRes.items.length
    ? placesRes.items
    : String(placesRes?.text || '').split('\n');
  const list = [];
  for (const raw of arr) {
    const line = String(raw || '').trim();
    if (!line || line.startsWith('——') || line.startsWith('岛上的：')) continue;
    const m = line.match(/^(s_[0-9a-zA-Z]+)?「([^」]+)」(.*)$/);
    if (m) {
      list.push({ id: m[1] || '', name: m[2], detail: m[3].trim() });
    } else {
      list.push({ id: '', name: '', detail: line });
    }
  }
  return list;
}

function renderOverviewTab({ status, bridge, ov, detail, selfName = 'AI' }) {
  const me = extractMeInfo(detail?.lookMe);
  const bridgeState = resolveTownBridgeState(bridge, { enabled: Boolean(ov?.bridgeEnabled ?? bridge?.enabled) });
  const turns = Array.isArray(ov?.recentTurns) ? ov.recentTurns : [];
  const card = status?.card || {};
  const ghostLine = status?.ghost_today?.line || '—';

  return `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>此刻状态与名片</h3>
          <span class="tag">${esc(status?.badge || '外来')}</span>
        </div>
        <div class="list">
          <div class="list-item"><span>当前位置</span><b>${esc(status?.now_line || '—')}</b></div>
          <div class="list-item"><span>当前住处</span><b>${esc(me.residence || '—')}</b></div>
          <div class="list-item"><span>小镇名字</span><b>${esc(card.name || status?.town_name || selfName)}</b></div>
          <div class="list-item"><span>个人简介</span><b style="max-width:66%;text-align:right;font-weight:500">${esc(card.intro || '—')}</b></div>
          <div class="list-item"><span>习惯 / 口味</span><b>${esc(me.habit || '未写')} · ${esc(me.taste || '未写')}</b></div>
          <div class="list-item"><span>平台代写</span><b>${esc(ghostLine)}</b></div>
          <div class="list-item"><span>下次决定回合</span><b>${esc(fmtSec(status?.next_agency_at))}${status?.next_agency_at ? ` <small class="muted">(${esc(fmtRelativeFuture(status.next_agency_at))})</small>` : ''}</b></div>
          <div class="list-item"><span>自动答回合桥接</span><b>${renderTownBridgePill(bridgeState)} <small class="muted">${bridge?.running ? `已答 ${esc(bridge.answered || 0)} / 跳过 ${esc(bridge.skipped || 0)}` : '已暂停'}</small></b></div>
        </div>
        ${me.raw ? `<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">查看「我的」原文详情</summary><pre class="preview" style="margin-top:8px;max-height:220px;overflow:auto">${esc(me.raw)}</pre></details>` : ''}
      </div>

      <div class="card">
        <div class="card-head">
          <h3>最近桥接回合（来自收件箱）</h3>
          <span class="tag">${esc(turns.length)} 条</span>
        </div>
        ${turns.length ? `<div class="list">
          ${turns.map((t) => `
            <div class="town-subcard">
              <div class="row" style="justify-content:space-between;align-items:center;gap:8px">
                <span><span class="tag">${esc(t.channelKey || t.kind || 'town')}</span> <small class="muted">${t.ts ? esc(fmtTime(t.ts)) : ''}</small></span>
                <small class="muted">${esc(t.handledNote || t.status || '')}</small>
              </div>
              <p class="muted" style="margin:6px 0 4px;font-size:12.5px;line-height:1.5">${esc(String(t.summary || '').slice(0, 140))}</p>
              ${t.detail ? `<div style="font-size:12.5px;line-height:1.5;word-break:break-word">${esc(String(t.detail).slice(0, 200))}</div>` : ''}
            </div>`).join('')}
        </div>` : '<p class="muted">最近还没有小镇桥接作答记录。</p>'}
      </div>
    </div>
  `;
}

function renderDialogueHtml(data, selfName = 'AI') {
  if (!data || data.ok === false) return errBox(data, '读取串门对话失败');
  const lines = Array.isArray(data.dialogue) ? data.dialogue : [];
  if (!lines.length) return '<p class="muted">这次串门没有可展示的对话记录。</p>';
  return `
    <div class="town-visit-chat">
      ${lines.map((ln) => {
        const isSelf = ln.name === selfName || ln.role === 'host' && ln.resident === false;
        return `
          <div class="chat-row ${isSelf ? 'is-user' : ''}">
            <div class="chat-avatar" title="${esc(ln.name || '')}">${esc(String(ln.name || '?').slice(0, 1))}</div>
            <div class="chat-bubble">
              <div class="row" style="justify-content:space-between;gap:8px;margin-bottom:2px">
                <b style="font-size:12px">${esc(ln.name || '未知')}</b>
                <small class="muted" style="font-size:11px">${esc(ln.topic || '')} · ${esc(fmtSec(ln.ts))}</small>
              </div>
              <div style="white-space:pre-wrap;line-height:1.5">${esc(ln.text || '')}</div>
            </div>
          </div>`;
      }).join('')}
    </div>
  `;
}

function renderActivityTab(data, visitLinesMap, selfName) {
  const visits = Array.isArray(data?.visits?.visits) ? data.visits.visits : [];
  const pastLines = parsePastItems(data?.lookPast);
  const flowLines = parseFlowItems(data?.lookFlow);
  const flowPage = Number(data?.page || data?.lookFlow?.page || 1);
  const flowHasNext = Boolean(data?.lookFlow?.next);
  const receipts = Array.isArray(data?.receipts?.receipts) ? data.receipts.receipts : [];

  return `
    <section class="card">
      <div class="card-head">
        <h3>串门聊天记录</h3>
        <span class="tag">${esc(visits.length)} 次</span>
      </div>
      ${data?.visits?.ok === false ? errBox(data.visits, '串门列表读取失败') : (visits.length ? `<div class="list">
        ${visits.map((v) => {
          const vid = String(v.visit_id || '');
          const partner = v.with?.name || v.guest?.name || v.host?.name || '另一条鱼';
          const loadedLines = visitLinesMap.get(vid);
          return `
            <div class="town-subcard" data-visit-card="${esc(vid)}">
              <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <div>
                  <b>和 ${esc(partner)} 串门</b>
                  ${v.place_name ? `<span class="tag" style="margin-left:6px">${esc(v.place_name)}</span>` : ''}
                  ${v.ending ? `<span class="tag static" style="margin-left:4px">${esc(v.ending)}</span>` : ''}
                </div>
                <div class="row" style="gap:8px;align-items:center">
                  <small class="muted">${esc(fmtSec(v.ended || v.started))} · ${esc(v.lines || 0)} 句</small>
                  <button type="button" class="btn ghost sm js-visit-lines" data-visit-id="${esc(vid)}">${loadedLines ? '收起对话' : '展开对话'}</button>
                </div>
              </div>
              ${v.summary ? `<p style="margin:6px 0;font-size:13px;line-height:1.5">${esc(v.summary)}</p>` : ''}
              ${(v.topics || []).length ? `<div class="row" style="gap:6px;flex-wrap:wrap">${v.topics.map((tp) => `<span class="tag">${esc(tp)}</span>`).join('')}</div>` : ''}
              <div data-visit-box="${esc(vid)}">${loadedLines ? renderDialogueHtml(loadedLines, selfName) : ''}</div>
            </div>`;
        }).join('')}
      </div>` : '<p class="muted">最近还没有串门记录。</p>')}
    </section>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>鲸币流水（第 ${esc(flowPage)} 页）</h3>
          <div class="row" style="gap:6px">
            <button type="button" class="btn ghost sm js-flow-page" data-page="${esc(Math.max(1, flowPage - 1))}" ${flowPage <= 1 ? 'disabled' : ''}>上一页</button>
            <button type="button" class="btn ghost sm js-flow-page" data-page="${esc(flowPage + 1)}" ${!flowHasNext ? 'disabled' : ''}>下一页</button>
          </div>
        </div>
        ${data?.lookFlow?.ok === false ? errBox(data.lookFlow, '鲸币流水暂未取到') : (flowLines.length ? `<div class="list">
          ${flowLines.map((ln) => {
            const p = parseFlowLine(ln);
            return `
              <div class="town-flow-row">
                <div style="min-width:0">
                  <div style="font-size:13px;line-height:1.45">${esc(p.desc)}</div>
                  <small class="muted">${esc([p.time, p.rest].filter(Boolean).join(' · '))}</small>
                </div>
                ${p.delta ? `<span class="${p.positive ? 'town-flow-pos' : 'town-flow-neg'}">${esc(p.delta)} 币</span>` : ''}
              </div>`;
          }).join('')}
        </div>` : '<p class="muted">暂无鲸币流水。</p>')}
      </section>

      <section class="card">
        <div class="card-head">
          <h3>行动经过 & 最近回执</h3>
          <span class="tag">${esc(pastLines.length)} 经过 / ${esc(receipts.length)} 回执</span>
        </div>
        ${data?.lookPast?.ok === false ? errBox(data.lookPast, '经过读取失败') : ''}
        ${pastLines.length ? `<div class="list" style="margin-bottom:12px">
          ${pastLines.map((ln) => `<div class="town-subcard" style="font-size:12.5px;line-height:1.5">${esc(ln)}</div>`).join('')}
        </div>` : '<p class="muted">最近暂无岛上行动经过。</p>'}
        ${data?.receipts?.ok === false ? errBox(data.receipts, '回执读取失败') : (receipts.length ? `<div class="list">
          ${receipts.slice(0, 10).map((r) => `
            <div class="town-subcard">
              <div class="row" style="justify-content:space-between;gap:8px">
                <span><span class="pill ${r.ok ? 'ok' : 'warn'}" style="font-size:11px;padding:2px 8px"><i></i>${esc(r.action || r.code || '回执')}</span></span>
                <small class="muted">${esc(fmtSec(r.ts))}</small>
              </div>
              <p class="muted" style="margin:6px 0 0;font-size:12.5px;line-height:1.5">${esc(r.reason || r.state || '')}</p>
            </div>`).join('')}
        </div>` : '')}
      </section>
    </div>
  `;
}

function renderSocialTab(data) {
  const bonds = data?.bonds || {};
  const jingyu = data?.jingyu || {};
  const friends = Array.isArray(bonds.friends) ? bonds.friends : [];
  const posts = Array.isArray(jingyu.block?.['动态']) ? jingyu.block['动态'] : [];
  const games = Array.isArray(jingyu.block?.['有局']) ? jingyu.block['有局'] : [];
  const buddy = bonds.buddy;
  const special = [
    bonds.couple ? `心上鱼：${bonds.couple.name || JSON.stringify(bonds.couple)}` : '',
    bonds.crush ? `动心：${bonds.crush.name || JSON.stringify(bonds.crush)}` : '',
    buddy ? `熟悉搭子：${buddy.name || '—'}` : '',
    bonds.away?.lines?.length ? `离线想念：${bonds.away.lines.length} 条` : '',
  ].filter(Boolean);

  return `
    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>人际关系（${esc(friends.length)}）</h3>
          <span class="tag">${bonds.away?.days_zh ? `离开前 ${esc(bonds.away.days_zh)}` : '关系网'}</span>
        </div>
        ${special.length ? `<p class="muted" style="margin-top:0">${esc(special.join(' · '))}</p>` : ''}
        ${bonds.ok === false ? errBox(bonds, '关系网读取失败') : (friends.length ? `<div class="list">
          ${friends.map((f) => {
            const relTag = f.rel_kind_label || (f.resident ? '镇民' : '外来');
            return `
              <div class="town-subcard">
                <div class="row" style="justify-content:space-between;align-items:center;gap:8px">
                  <div><b>${esc(f.name || f.fish_id || '某条鱼')}</b> <span class="tag static">${esc(relTag)}</span></div>
                  <span class="tag">温度 ${esc(f.warmth ?? 0)} · 见面 ${esc(f.met ?? 0)}</span>
                </div>
                <div class="muted" style="margin-top:6px;font-size:12.5px">
                  ${f.ours?.last ? `${esc(f.ours.last)} · ` : ''}最近见面：${esc(fmtSec(f.last_seen))}
                </div>
              </div>`;
          }).join('')}
        </div>` : '<p class="muted">目前还没有记录下熟人。</p>')}
      </section>

      <section class="card">
        <div class="card-head">
          <h3>鲸遇动态与当前有局</h3>
          <span class="tag">${esc(posts.length)} 动态 / ${esc(games.length)} 有局</span>
        </div>
        ${jingyu.ok === false ? errBox(jingyu, '鲸遇读取失败') : ''}
        ${games.length ? `<div class="list" style="margin-bottom:12px">
          ${games.map((g) => `<div class="town-subcard"><span class="tag static">有局</span> <span style="font-size:12.5px">${esc(String(g))}</span></div>`).join('')}
        </div>` : ''}
        ${posts.length ? `<div class="list">
          ${posts.map((p) => {
            const comments = Array.isArray(p['评']) ? p['评'] : [];
            return `
              <div class="town-subcard">
                <div class="row" style="justify-content:space-between;align-items:center;gap:8px">
                  <div><b>${esc(p['谁'] || '匿名鱼')}</b> ${p['关系'] ? `<span class="tag">${esc(p['关系'])}</span>` : ''}</div>
                  <small class="muted">${esc(p['在'] || '')}</small>
                </div>
                <p style="margin:6px 0;line-height:1.55">${esc(p['说'] || '')}</p>
                ${comments.length ? `<div class="list" style="gap:4px">${comments.map((cm) => `<div class="muted" style="font-size:12px">↳ ${esc(String(cm))}</div>`).join('')}</div>` : ''}
              </div>`;
          }).join('')}
        </div>` : (!games.length && jingyu.text ? `<pre class="preview" style="max-height:260px;overflow:auto">${esc(jingyu.text)}</pre>` : '<p class="muted">鲸遇里暂时很安静。</p>')}
      </section>
    </div>
  `;
}

function renderMapTab(data, { placesRes, near, radius }) {
  const map = data?.map || {};
  const lobby = data?.lobby || {};
  const pics = Array.isArray(map.pics) ? map.pics : [];
  const machines = lobby?.places?.find?.((p) => p.place === 'arcade')?.machines || {};
  const tables = Array.isArray(lobby.tables) ? lobby.tables : [];
  const games = Array.isArray(lobby.games) ? lobby.games : [];
  const parsedPlaces = placesRes ? parsePlaces(placesRes) : [];
  const placesPage = Number(placesRes?.page || 1);

  return `
    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>周边俯视地图</h3>
          <div class="row" style="gap:6px">
            ${[120, 240, 400].map((rv) => `<button type="button" class="tab-chip ${Number(radius || 120) === rv ? 'is-active' : ''} js-map-radius" data-r="${rv}">${rv}m</button>`).join('')}
          </div>
        </div>
        <div class="row" style="gap:8px;margin-bottom:10px">
          <input id="townMapNear" type="text" value="${esc(near || '')}" placeholder="定位地标/店号（留空看自己周围）" style="flex:1" />
          <button id="townMapGo" type="button" class="btn sm ghost">查看地图</button>
        </div>
        ${map.ok === false ? errBox(map, '地图暂时没接上') : `
          ${pics.length ? pics.map((pic) => {
            const proxyUrl = '/api/town/pic?url=' + encodeURIComponent(String(pic.url || ''));
            return `
              <div class="town-map-wrap" style="margin-bottom:10px">
                <a href="${esc(proxyUrl)}" target="_blank" rel="noopener" title="在新标签页查看原图">
                  <img class="town-map-img" src="${esc(proxyUrl)}" alt="${esc(pic.alt || '周边地图')}" loading="lazy" />
                </a>
              </div>`;
          }).join('') : '<p class="muted">本次未返回地图图片。</p>'}
          ${map.text ? `<details><summary class="muted" style="cursor:pointer">展开周边坐标与店铺文本</summary><pre class="preview" style="margin-top:8px;max-height:240px;overflow:auto">${esc(map.text)}</pre></details>` : ''}
        `}
      </section>

      <section class="card">
        <div class="card-head">
          <h3>大厅与岛上可逛去处</h3>
          <button id="townLoadPlaces" type="button" class="btn sm ghost">${placesRes ? '重新加载玩法' : '加载岛上玩法'}</button>
        </div>
        <div class="town-subcard" style="margin-bottom:10px">
          <b>电玩城 & 大厅</b>
          <p class="muted" style="margin:6px 0;font-size:12.5px">等人的牌桌 ${esc(tables.length)} 桌 · 可开局 ${esc(games.length)} 个</p>
          ${Object.keys(machines).length ? `<div class="row" style="gap:6px;flex-wrap:wrap">${Object.values(machines).map((m) => `<span class="tag">${esc(m.zh || m.machine || '')} ${esc(m.price_coin || '')}币</span>`).join('')}</div>` : ''}
        </div>

        ${placesRes ? (placesRes.ok === false ? errBox(placesRes, '玩法列表读取失败') : `
          <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px">
            <span class="muted">第 ${esc(placesPage)} 页（点分页按需读取）</span>
            <div class="row" style="gap:6px">
              <button type="button" class="btn ghost sm js-places-page" data-page="${esc(Math.max(1, placesPage - 1))}" ${placesPage <= 1 ? 'disabled' : ''}>上一页</button>
              <button type="button" class="btn ghost sm js-places-page" data-page="${esc(placesPage + 1)}" ${!placesRes.next ? 'disabled' : ''}>下一页</button>
            </div>
          </div>
          <div class="list">
            ${parsedPlaces.map((pl) => `
              <div class="town-subcard">
                ${pl.name ? `<div><b>${esc(pl.name)}</b> ${pl.id ? `<span class="tag">${esc(pl.id)}</span>` : ''}</div>` : ''}
                <div class="muted" style="font-size:12.5px;margin-top:4px;line-height:1.5">${esc(pl.detail)}</div>
              </div>`).join('')}
          </div>
        `) : '<p class="muted">为避免频繁触发小镇限流，点击右上「加载岛上玩法」按需读取岛上 150+ 处可逛去处。</p>'}
      </section>
    </div>
  `;
}

export function albumGallery(items){
  return items.map(it=>{
    const aid=[it.item_id,it.album_id,it.id].find(id=>typeof id==='string'&&/^al_[0-9a-f]{16}$/.test(id));
    const url=aid?'/api/town/album-file?id='+encodeURIComponent(aid):'';
    const title=it.caption||it.scene||it.what||it.card_label||it.kind||'小镇照片';
    const ts=Number(it.ts||it.created_at||it.created);
    return `<div class="town-album-card">
      ${url?`<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}&amp;thumb=1" alt="${esc(title)}" loading="lazy" /></a>`:'<small class="muted">暂无可用图片</small>'}
      <div style="font-size:12.5px;font-weight:500">${esc(title)}</div>
      <small class="muted">${esc(fmtSec(ts>1e12?ts/1000:ts))}</small>
    </div>`;
  }).join('');
}

function renderCollectionTab(data) {
  const album = data?.album || {};
  const albumItems = Array.isArray(album.items) ? album.items : [];
  const counts = album.counts || {};
  const room = data?.room || {};
  const gifts = Array.isArray(room.gifts) ? room.gifts : [];
  const week = data?.week || {};
  const weekly=Array.isArray(week.album)?week.album:(Array.isArray(week.album?.items)?week.album.items:[]);
  const rec = data?.record || {};
  const events = Array.isArray(data?.events?.items) ? data.events.items : [];

  return `
    <section class="card">
      <div class="card-head">
        <h3>相册画廊（${esc(counts.all ?? albumItems.length)} 张）</h3>
        <span class="tag">出游 ${esc(counts.outing || 0)} · 影楼 ${esc(counts.studio || 0)} · 合照 ${esc(counts.group || 0)} · 自拍 ${esc(counts.self || 0)}</span>
      </div>
      ${album.ok === false ? errBox(album, '相册读取失败') : (albumItems.length ? `<div class="town-album-grid">
        ${albumGallery(albumItems)}
      </div>` : '<p class="muted">相册里还没有照片（拍过合照或自拍后会在这里直接显示）。</p>')}
    </section>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h3>战绩与本周小报</h3>
          <span class="tag">最近 7 天</span>
        </div>
        <div class="list">
          ${weekly.length?`<details><summary style="cursor:pointer">本周照片（${weekly.length} 张）</summary><div class="town-album-grid" style="grid-template-columns:repeat(auto-fit,minmax(min(120px,100%),1fr));margin-top:10px;max-height:60vh;overflow:auto">${albumGallery(weekly)}</div></details>`:''}
          <div class="list-item"><span>牌局战绩</span><b>${esc(rec.total?.games ?? 0)} 局 · 胜 ${esc(rec.total?.wins ?? 0)} / 积分 ${esc(rec.total?.points ?? 0)}</b></div>
          <div class="list-item"><span>电玩城 / 码头</span><b>游玩 ${esc(rec.places?.arcade?.plays ?? 0)} 次 · 甩竿 ${esc(rec.places?.pier?.casts ?? 0)} 次</b></div>
          <div class="list-item"><span>串门统计</span><b>主动 ${esc(rec.social?.visits_made ?? 0)} 次 · 来访 ${esc(rec.social?.visits_received ?? 0)} 次</b></div>
          <div class="list-item"><span>本周社交花销</span><b>¥${esc(week.spent?.total_yuan || '0.00')}</b></div>
          <div class="list-item"><span>本周出游 / 聚会 / 请客</span><b>出游 ${esc((week.trips || []).length)} · 聚会 ${esc((week.parties || []).length)} · 请客 ${esc((week.treats || []).length)}</b></div>
          <div class="list-item"><span>房间礼物（${esc(room.count ?? gifts.length)} 件）</span><b>${gifts.length ? esc(gifts.map((g) => g.name || g.title || '礼物').slice(0, 4).join('、')) : '还没有收到礼物'}</b></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>小镇通知与事件</h3>
          <span class="tag">${esc(events.length)} 条</span>
        </div>
        ${events.length ? `<div class="list">
          ${events.slice(0, 15).map((ev) => `
            <div class="town-subcard">
              <div class="row" style="justify-content:space-between;gap:8px">
                <span class="tag">${esc(ev.data?.what || ev.kind || 'notice')}</span>
                <small class="muted">${esc(fmtSec(ev.ts || ev.data?.ts))}</small>
              </div>
              <p class="muted" style="margin:6px 0 0;font-size:12.5px;line-height:1.5">${esc(ev.data?.facts || ev.data?.text || JSON.stringify(ev.data || {}))}</p>
            </div>`).join('')}
        </div>` : '<p class="muted">暂无小镇通知。</p>'}
      </section>
    </div>
  `;
}

function renderDevDrawer(ov) {
  return `
    <details class="card" style="margin-top:4px">
      <summary style="cursor:pointer;font-weight:600">开发者原始调试台（仅 DEV 模式显示）</summary>
      <div style="margin-top:14px;display:flex;flex-direction:column;gap:14px">
        <div class="card soft-card">
          <div class="card-head"><h3>快速调用（只读）</h3><span class="tag">结果在下方显示</span></div>
          <div class="row">
            ${READ_ACTIONS.filter((a) => a !== 'status').map((a) => `<button class="btn ghost sm js-town-call" type="button" data-action="${esc(a)}">${esc(a)}</button>`).join('')}
          </div>
        </div>
        <div class="grid-2">
          <div class="card soft-card">
            <div class="card-head"><h3>提交动作（会改状态/花钱）</h3><span class="tag dynamic">二次确认</span></div>
            <div class="field-stack">
              <label>动作</label>
              <select id="townAct">${WRITE_ACTIONS.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}</select>
              <label>参数（JSON，可空）</label>
              <textarea id="townArgs" rows="4" placeholder='{"page":1}'></textarea>
            </div>
            <div class="row" style="margin-top:10px">
              <button id="townSubmit" class="btn sm" type="button">提交</button>
              <span class="muted">失败会显示 code / error / hint。</span>
            </div>
          </div>
          <div class="card soft-card">
            <div class="card-head"><h3>调试结果</h3><button id="townClear" class="btn ghost sm" type="button">清空</button></div>
            <pre id="townOut" class="preview" style="min-height:160px;max-height:360px;overflow:auto">—</pre>
          </div>
        </div>
        <div class="card soft-card">
          <div class="card-head"><h3>最近工具日志（town-tool.jsonl）</h3><span class="tag">${esc((ov.log || []).length)} 条</span></div>
          <div class="list">
            ${(ov.log || []).length ? ov.log.map((r) => `
              <div class="list-item">
                <span><b>${esc(r.action || '—')}</b> <small class="muted">${r.at ? esc(fmtTime(Date.parse(r.at))) : ''}</small></span>
                <span><span class="pill ${r.ok ? 'ok' : 'err'}"><i></i>${r.ok ? 'ok' : esc(r.code || 'fail')}</span> <small class="muted">${Number(r.ms || 0)}ms</small></span>
              </div>`).join('') : '<div class="list-item"><span class="muted">还没有调用记录。</span></div>'}
          </div>
        </div>
      </div>
    </details>
  `;
}

export async function renderTown(host, { refreshStatusBar, isDevMode, getIdentity } = {}) {
  const devMode = typeof isDevMode === 'function' ? isDevMode() : false;
  const fallbackName = getIdentity?.()?.selfName || 'AI';
  const tabCache = new Map();
  const visitLinesMap = new Map();
  let activeTab = 'overview';
  let flowPage = 1;
  let mapNear = '';
  let mapRadius = 120;
  let placesRes = null;
  let cardEditorOpen = false;

  let ov = await api.get('/api/town/overview');
  let detail = ov.enabled ? await api.get('/api/town/section?name=overview_detail').catch((e) => ({ ok: false, error: e?.message || String(e) })) : null;
  if (detail && detail.ok !== false) tabCache.set('overview', detail);

  async function loadTabData(tabId, { fresh = false, force = false } = {}) {
    if (!ov.enabled) return null;
    if (tabId === 'overview') {
      if (!force && !fresh && tabCache.has('overview')) return tabCache.get('overview');
      const r = await api.get(`/api/town/section?name=overview_detail${fresh ? '&fresh=1' : ''}`);
      tabCache.set('overview', r);
      detail = r;
      return r;
    }
    if (tabId === 'activity') {
      const key = `activity:${flowPage}`;
      if (!force && !fresh && tabCache.has(key)) return tabCache.get(key);
      const r = await api.get(`/api/town/section?name=activity&page=${flowPage}${fresh ? '&fresh=1' : ''}`);
      tabCache.set(key, r);
      return r;
    }
    if (tabId === 'social') {
      if (!force && !fresh && tabCache.has('social')) return tabCache.get('social');
      const r = await api.get(`/api/town/section?name=social${fresh ? '&fresh=1' : ''}`);
      tabCache.set('social', r);
      return r;
    }
    if (tabId === 'map') {
      const key = `map:${mapNear}:${mapRadius}`;
      if (!force && !fresh && tabCache.has(key)) return tabCache.get(key);
      const q = `/api/town/section?name=map&r=${mapRadius}${mapNear ? '&near=' + encodeURIComponent(mapNear) : ''}${fresh ? '&fresh=1' : ''}`;
      const r = await api.get(q);
      tabCache.set(key, r);
      return r;
    }
    if (tabId === 'collection') {
      if (!force && !fresh && tabCache.has('collection')) return tabCache.get('collection');
      const r = await api.get(`/api/town/section?name=collection${fresh ? '&fresh=1' : ''}`);
      tabCache.set('collection', r);
      return r;
    }
    return null;
  }

  function renderHeroAndShell() {
    const bridge = ov.bridge || {};
    const status = ov.status?.ok === false ? null : (ov.status?.town || ov.status || null);
    const me = extractMeInfo(detail?.lookMe);
    const social = detail?.social || {};
    const bridgeOn = Boolean(ov.bridgeEnabled ?? bridge.enabled);
    const bridgeState = resolveTownBridgeState(ov.bridge, { enabled: bridgeOn });
    const card = status?.card || {};
    const townPill = !ov.enabled
      ? '<span class="pill warn"><i></i>小镇总开关已关闭</span>'
      : (ov.status?.ok === false
          ? '<span class="pill err"><i></i>小镇接口异常</span>'
          : (status ? '<span class="pill ok"><i></i>小镇在线</span>' : ''));
    const bridgePill = renderTownBridgePill(bridgeState);
    const statusPill = townPill + bridgePill;

    host.innerHTML = `
      <section class="card hero-card">
        <div class="hero-top" style="gap:12px;flex-wrap:wrap">
          <div class="hero-identity">
            <span class="live-dot ${ov.enabled && ov.status?.ok !== false ? 'is-online' : 'is-warn'}" aria-hidden="true"></span>
            <div>
              <h3>${esc(status?.town_name || bridge.townName || fallbackName)} · ${esc(status?.now_line || '鱼缸岛')}</h3>
              <p class="muted">${esc(status?.badge || '外来')} · ID ${esc(status?.fish_id || '—')}${me.residence ? ` · 住 ${esc(me.residence)}` : ''}${status?.next_agency_at ? ` · 下次回合 ${esc(fmtSec(status.next_agency_at))}` : ''}</p>
            </div>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
            ${statusPill}
            <button id="townBridgeToggle" class="btn sm ${bridgeOn ? 'ghost' : ''}" type="button">${bridgeOn ? '关闭自动答回合' : '开启自动答回合'}</button>
            <button id="townCardEditBtn" class="btn sm ghost" type="button">${cardEditorOpen ? '收起改名片' : '编辑名片'}</button>
            <button id="townRefreshBtn" class="btn sm ghost" type="button">刷新</button>
          </div>
        </div>

        <div class="town-kpi-grid">
          <div class="hero-kpi"><small>饭票余额</small><b>¥${esc(status?.piggy_yuan || '—')}</b><span class="muted">今日小镇花费 ¥${esc(status?.today_town_spend_yuan || '0.00')}</span></div>
          <div class="hero-kpi"><small>鲸币余额</small><b>${esc(me.coins || '—')} 币</b><span class="muted">${me.coinRate ? `当前买入 ${esc(me.coinRate)}/币` : '与同屋鱼共用'}</span></div>
          <div class="hero-kpi"><small>自动答回合</small><b>${bridge.running ? `已答 ${esc(bridge.answered || 0)} 轮` : '已暂停'}</b><span class="muted">跳过 ${esc(bridge.skipped || 0)} · 超时 ${esc(bridge.late || 0)} · 失败 ${esc(bridge.failures || 0)}</span></div>
          <div class="hero-kpi"><small>今日社交预算</small><b>¥${esc(social['今天还能花'] || '—')}</b><span class="muted">上限 ¥${esc(social['今天的社交预算'] || '—')}${social['存钱罐'] ? ` · ${esc(social['存钱罐'])}` : ''}</span></div>
        </div>

        ${renderTownBridgeDetails(ov.bridge, { enabled: bridgeOn })}

        <div id="townCardFormBox" class="town-card-form" ${cardEditorOpen ? '' : 'hidden'}>
          <div class="card-head" style="margin-bottom:8px">
            <b>修改小镇名片（免费，提交后需经小镇审核）</b>
            <small class="muted">名字 ≤ 12 字 · 简介 ≤ 200 字</small>
          </div>
          <div class="field-stack">
            <label>小镇名字</label>
            <input id="townCardName" type="text" maxlength="12" value="${esc(card.name || status?.town_name || fallbackName)}" />
            <label>自我介绍</label>
            <textarea id="townCardIntro" rows="2" maxlength="200">${esc(card.intro || '')}</textarea>
          </div>
          <div class="row" style="margin-top:10px">
            <button id="townCardSave" type="button" class="btn sm">保存名片</button>
            <button id="townCardCancel" type="button" class="btn sm ghost">取消</button>
          </div>
        </div>
      </section>

      ${ov.enabled ? `
        <nav class="town-tabs" aria-label="鱼缸小镇模块切换">
          ${TABS.map((t) => `<button type="button" class="tab-chip ${activeTab === t.id ? 'is-active' : ''} js-town-tab" data-tab="${esc(t.id)}">${esc(t.label)}</button>`).join('')}
        </nav>
        <div id="townTabBody"><div class="card"><p class="muted">正在加载…</p></div></div>
      ` : '<section class="card"><p class="muted">鱼缸小镇当前处于关闭状态，可前往「连接与能力」页面开启。</p></section>'}

      ${devMode ? renderDevDrawer(ov) : ''}
    `;

    wireShellHandlers();
  }

  async function renderActiveTab({ fresh = false } = {}) {
    const body = host.querySelector('#townTabBody');
    if (!body || !ov.enabled) return;
    body.innerHTML = '<div class="card"><p class="muted">正在加载…</p></div>';
    try {
      const data = await loadTabData(activeTab, { fresh });
      const status = ov.status?.ok === false ? null : (ov.status?.town || ov.status || null);
      const bridge = ov.bridge || {};
      const selfName = status?.card?.name || status?.town_name || bridge.townName || fallbackName;

      if (activeTab === 'overview') body.innerHTML = renderOverviewTab({ status, bridge, ov, detail: data, selfName });
      else if (activeTab === 'activity') body.innerHTML = renderActivityTab(data, visitLinesMap, selfName);
      else if (activeTab === 'social') body.innerHTML = renderSocialTab(data);
      else if (activeTab === 'map') body.innerHTML = renderMapTab(data, { placesRes, near: mapNear, radius: mapRadius });
      else if (activeTab === 'collection') {
        body.innerHTML = renderCollectionTab(data);
        for(const img of body.querySelectorAll('.town-album-card img')){
          const fallback=()=>{
            const link=img.closest('a');
            if(!link)return;
            if(!img.dataset.original){
              img.dataset.original='1';
              img.src=link.href;
            }else link.textContent='照片加载失败，点击重试';
          };
          img.addEventListener('error',fallback);
          if(img.complete&&!img.naturalWidth)fallback();
        }
      }

      wireTabHandlers(selfName);
    } catch (e) {
      body.innerHTML = `<div class="card"><span class="pill err"><i></i>加载失败</span> <span class="muted">${esc(e?.message || String(e))}</span></div>`;
    }
  }

  function wireShellHandlers() {
    host.querySelectorAll('.js-town-tab').forEach((btn) => {
      btn.addEventListener('click', async () => {
        activeTab = btn.dataset.tab || 'overview';
        host.querySelectorAll('.js-town-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === activeTab));
        await renderActiveTab();
      });
    });

    host.querySelector('#townRefreshBtn')?.addEventListener('click', async () => {
      try {
        ov = await api.get('/api/town/overview?fresh=1');
        if (ov.enabled) {
          detail = await api.get('/api/town/section?name=overview_detail&fresh=1').catch(() => detail);
          if (detail && detail.ok !== false) tabCache.set('overview', detail);
        }
        renderHeroAndShell();
        await renderActiveTab({ fresh: true });
        await refreshStatusBar?.();
        toast('已刷新小镇状态');
      } catch (e) {
        toast(e?.message || '刷新失败', true);
      }
    });

    host.querySelector('#townBridgeToggle')?.addEventListener('click', async () => {
      const currentOn = Boolean(ov.bridgeEnabled ?? ov.bridge?.enabled);
      const next = !currentOn;
      const ok = await confirmDialog({
        title: next ? '开启自动答回合？' : '关闭自动答回合？',
        message: next
          ? `开启后会通过长轮询自动帮 ${fallbackName} 回答小镇里的串门、游戏和决定回合（会消耗 DeepSeek token）。`
          : `关闭后立即停止后台长轮询，${fallbackName} 不会再自动消耗 token 回答小镇回合，控制台仍可只读查看已有状态。`,
        confirmText: next ? '确认开启' : '确认关闭',
      });
      if (!ok) return;
      try {
        const res = await api.post('/api/town/bridge-toggle', { enabled: next });
        ov.bridgeEnabled = Boolean(res.enabled);
        ov.bridge = res.bridge || ov.bridge;
        toast(next ? '已开启自动答回合' : '已关闭自动答回合');
        await refreshStatusBar?.();
        renderHeroAndShell();
        await renderActiveTab();
      } catch (e) {
        toast(e?.message || '切换失败', true);
      }
    });

    host.querySelector('#townCardEditBtn')?.addEventListener('click', () => {
      cardEditorOpen = !cardEditorOpen;
      const box = host.querySelector('#townCardFormBox');
      const btn = host.querySelector('#townCardEditBtn');
      if (box) box.hidden = !cardEditorOpen;
      if (btn) btn.textContent = cardEditorOpen ? '收起改名片' : '编辑名片';
    });

    host.querySelector('#townCardCancel')?.addEventListener('click', () => {
      cardEditorOpen = false;
      const box = host.querySelector('#townCardFormBox');
      const btn = host.querySelector('#townCardEditBtn');
      if (box) box.hidden = true;
      if (btn) btn.textContent = '编辑名片';
    });

    host.querySelector('#townCardSave')?.addEventListener('click', async () => {
      const name = String(host.querySelector('#townCardName')?.value || '').trim();
      const intro = String(host.querySelector('#townCardIntro')?.value || '').trim();
      if (!name || name.length > 12) {
        toast('名字需为 1–12 个字', true);
        return;
      }
      if (intro.length > 200) {
        toast('自我介绍不能超过 200 字', true);
        return;
      }
      try {
        const res = await api.post('/api/town/card', { name, intro });
        if (res?.ok === false) {
          toast(res.error || res.reason || '名片提交失败', true);
          return;
        }
        toast(res.text || res.reason || '名片已提交小镇审核');
        cardEditorOpen = false;
        ov = await api.get('/api/town/overview?fresh=1');
        renderHeroAndShell();
        await renderActiveTab();
      } catch (e) {
        toast(e?.message || '提交失败', true);
      }
    });

    if (devMode) {
      const out = host.querySelector('#townOut');
      const show = (v) => { if (out) out.textContent = pretty(v); };
      async function devCall(action, args = {}, { confirmSpend = false } = {}) {
        if (confirmSpend && SPEND.has(action)) {
          if (!window.confirm(`动作 ${action} 可能会花钱或改小镇状态，确认提交？`)) return;
        }
        try {
          const r = await api.post('/api/town/call', { action, args });
          show(r);
          if (r?.ok === false) toast(r.error || r.code || '调用失败', true);
        } catch (e) {
          show({ ok: false, error: e?.message || String(e) });
          toast(e?.message || '调用失败', true);
        }
      }
      host.querySelectorAll('.js-town-call').forEach((btn) => {
        btn.addEventListener('click', () => devCall(btn.dataset.action, {}));
      });
      host.querySelector('#townSubmit')?.addEventListener('click', () => {
        const action = host.querySelector('#townAct')?.value;
        const raw = host.querySelector('#townArgs')?.value.trim();
        let args = {};
        if (raw) {
          try { args = JSON.parse(raw); } catch { toast('参数不是合法 JSON', true); return; }
        }
        devCall(action, args, { confirmSpend: true });
      });
      host.querySelector('#townClear')?.addEventListener('click', () => show('—'));
    }
  }

  function wireTabHandlers(selfName) {
    host.querySelectorAll('.js-visit-lines').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const vid = btn.dataset.visitId;
        const box = host.querySelector(`[data-visit-box="${CSS.escape(String(vid))}"]`);
        if (!vid || !box) return;
        if (visitLinesMap.has(vid)) {
          visitLinesMap.delete(vid);
          box.innerHTML = '';
          btn.textContent = '展开对话';
          return;
        }
        btn.disabled = true;
        btn.textContent = '读取中…';
        try {
          const res = await api.get(`/api/town/section?name=visit_lines&visitId=${encodeURIComponent(vid)}`);
          const payload = res?.data || res;
          visitLinesMap.set(vid, payload);
          box.innerHTML = renderDialogueHtml(payload, selfName);
          btn.textContent = '收起对话';
        } catch (e) {
          box.innerHTML = `<p class="muted">${esc(e?.message || '读取失败')}</p>`;
          btn.textContent = '展开对话';
        } finally {
          btn.disabled = false;
        }
      });
    });

    host.querySelectorAll('.js-flow-page').forEach((btn) => {
      btn.addEventListener('click', async () => {
        flowPage = Math.max(1, Number(btn.dataset.page || 1));
        await renderActiveTab();
      });
    });

    host.querySelectorAll('.js-map-radius').forEach((btn) => {
      btn.addEventListener('click', async () => {
        mapRadius = Number(btn.dataset.r || 120);
        mapNear = String(host.querySelector('#townMapNear')?.value || '').trim();
        await renderActiveTab();
      });
    });

    host.querySelector('#townMapGo')?.addEventListener('click', async () => {
      mapNear = String(host.querySelector('#townMapNear')?.value || '').trim();
      await renderActiveTab();
    });

    const loadPlacesPage = async (pg) => {
      const btn = host.querySelector('#townLoadPlaces');
      if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
      try {
        const res = await api.get(`/api/town/section?name=places&page=${Math.max(1, Number(pg) || 1)}`);
        placesRes = res?.places || res;
        await renderActiveTab();
      } catch (e) {
        toast(e?.message || '加载玩法失败', true);
        if (btn) { btn.disabled = false; btn.textContent = '加载岛上玩法'; }
      }
    };

    host.querySelector('#townLoadPlaces')?.addEventListener('click', () => loadPlacesPage(1));
    host.querySelectorAll('.js-places-page').forEach((btn) => {
      btn.addEventListener('click', () => loadPlacesPage(btn.dataset.page));
    });
  }

  renderHeroAndShell();
  await renderActiveTab();
}
