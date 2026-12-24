import { api } from '../api.js';
import { esc, fmtTime } from '../ui.js';

const watchLabels={video_clip:'片段分析',video_query:'索引追问',video_index:'字幕 / 故事板索引',debrief:'视频概览',link:'链接解析',find:'字幕检索',subtitles:'读取字幕'};

function badge(ok, label) {
  return `<span class="pill ${ok ? 'ok' : ''}" style="font-size:11px;padding:2px 8px"><i></i>${esc(label)}</span>`;
}

async function load(path, fallback = null) {
  try { return await api.get(path); } catch (e) { return fallback || { ok: false, error: e?.message || String(e) }; }
}

async function openThread(host, tid, button) {
  button.disabled = true;
  button.textContent = '读取中…';
  const data = await load('/api/qzone/thread?tid=' + encodeURIComponent(tid), { ok: false, comments: [] });
  const box = host.querySelector('[data-thread="' + CSS.escape(String(tid)) + '"]');
  if (box) {
    const comments = data.comments || [];
    box.innerHTML = comments.length
      ? comments.map((c) => `<div class="list-item" style="align-items:flex-start"><span style="min-width:64px">${esc(c.nick || c.nickname || '某人')}</span><span style="flex:1;white-space:pre-wrap">${esc(String(c.text || c.content || '').slice(0, 300))}</span></div>`).join('')
      : '<p class="muted" style="margin:6px 0">这条说说下面还没有能显示的评论（或读取失败）。</p>';
  }
  button.disabled = false;
  button.textContent = '看评论';
}

export async function renderBiliToday(host, { getIdentity } = {}) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  host.innerHTML = '<div class="card"><p class="muted">正在读取今天的足迹…</p></div>';
  const [bili, qz] = await Promise.all([load('/api/bili/today'), load('/api/qzone/today', { items: [] })]);
  const items = bili.items || [];
  const seen = qz.items || [];
  const liked = items.filter((x) => x.liked).length;
  const commented = items.filter((x) => x.commented).length;
  const qzLiked = seen.filter((x) => x.liked).length;
  const qzCommented = seen.filter((x) => x.commented).length;

  host.innerHTML = `
    <section class="grid-3">
      <div class="card">
        <div class="card-head"><h3>B站 · 今天刷过</h3><span class="pill ok"><i></i>${esc(items.length)} 条</span></div>
        <div class="list">
          <div class="list-item"><span>日期</span><b>${esc(bili.day || '')}</b></div>
          <div class="list-item"><span>点赞 / 评论</span><b>${esc(liked)} / ${esc(commented)}</b></div>
          <div class="list-item"><span>封面已加载</span><b id="biliLoadedCovers">0 张</b></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3>好友空间 · 今天翻过</h3><span class="pill ok"><i></i>${esc(seen.length)} 条</span></div>
        <div class="list">
          <div class="list-item"><span>日期</span><b>${esc(qz.day || '')}</b></div>
          <div class="list-item"><span>点赞 / 评论</span><b>${esc(qzLiked)} / ${esc(qzCommented)}</b></div>
          <div class="list-item"><span>带图</span><b>${esc(seen.filter((x) => (x.images || []).length).length)} 条</b></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3>这张页怎么用</h3><span class="tag">当天留 · 跨天自动清</span></div>
        <p class="muted">B站封面存在 <code>bili/watch-pool/&lt;日期&gt;/covers/</code>，好友动态的图存在 <code>qzone/seen-pool/&lt;日期&gt;/images/</code>；${esc(selfName)} 用 <code>bili(action="today")</code> 就能拿到封面本地路径去发图。</p>
        <div class="row"><button id="biliTodayReload" class="btn ghost sm" type="button">刷新</button></div>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>B站 · 视频（${esc(items.length)}）</h3><span class="tag">点封面看原图 / 点标题去 B站</span></div>
      ${bili.ok===false ? `<p class="muted">读取视频记录失败，${esc(bili.error||"请刷新重试")}</p>` : items.length ? `<div class="grid-3">
        ${items.map((it) => `
          <div class="card" style="padding:10px;display:flex;flex-direction:column;gap:8px">
            ${it.coverUrl ? `<a href="${esc(it.coverUrl)}" target="_blank" rel="noopener"><img class="js-bili-cover" src="${esc(it.coverUrl)}" alt="${esc(it.title)}" loading="lazy" style="width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:10px;background:#0002" /></a>` : '<div style="width:100%;aspect-ratio:16/9;border-radius:10px;background:#0001;display:flex;align-items:center;justify-content:center" class="muted">无封面</div>'}
            <a href="${esc(it.url)}" target="_blank" rel="noopener" style="font-weight:600;line-height:1.35;text-decoration:none;color:inherit">${esc(it.title || it.bvid)}</a>
            <div class="muted" style="font-size:12px">${esc(it.author || '未知 UP')} · ${esc(it.at ? fmtTime(it.at) : '')}</div>
            <div class="row" style="gap:6px;flex-wrap:wrap">
              <span class="tag">${esc(watchLabels[it.action]||'视频概览')}</span>
              ${badge(it.liked, it.liked ? '已点赞' : '未点赞')}
              ${badge(it.commented, it.commented ? '已评论' : '未评论')}
              <span class="tag" style="font-size:11px">${esc(it.bvid)}</span>
            </div>
          </div>`).join('')}
      </div>` : '<p class="muted">今天还没有视频记录。读取字幕、建立有效索引、命中片段或分析视频后会显示在这里。</p>'}
    </section>

    <section class="card">
      <div class="card-head"><h3>好友空间 · 说说动态（${esc(seen.length)}）</h3><span class="tag">她自己翻好友空间才会出现</span></div>
      ${seen.length ? seen.map((it) => `
        <div class="card" style="padding:12px;margin-bottom:10px">
          <div class="row" style="justify-content:space-between;align-items:center;gap:8px">
            <div><b>${esc(it.nick || '好友')}</b> <span class="muted" style="font-size:12px">${esc(it.time ? fmtTime(Number(it.time) * 1000) : (it.at ? fmtTime(it.at) : ''))}</span></div>
            <div class="row" style="gap:6px;flex-wrap:wrap">
              ${badge(it.liked, it.liked ? '她点过赞' : '没点赞')}
              ${badge(it.commented, it.commented ? '她评过' : '没评论')}
              <span class="tag" style="font-size:11px">评论 ${esc(it.commentCount || 0)}</span>
            </div>
          </div>
          <p style="white-space:pre-wrap;line-height:1.6;margin:8px 0">${esc(it.content || '（这条没有正文）')}</p>
          ${(it.images || []).length ? `<div class="row" style="gap:8px;flex-wrap:wrap">${(it.images || []).map((src) => `<img src="${esc(src)}" loading="lazy" style="width:160px;height:160px;object-fit:cover;border-radius:10px;background:#0001" />`).join('')}</div>` : ''}
          ${it.commented && it.commentText ? `<p class="muted" style="font-size:12px;margin:6px 0">她当时评论：「${esc(it.commentText)}」</p>` : ''}
          <div class="row" style="margin-top:8px"><button class="btn ghost sm js-thread" data-tid="${esc(it.tid)}" type="button">看评论</button></div>
          <div data-thread="${esc(it.tid)}" style="margin-top:6px"></div>
        </div>`).join('') : '<p class="muted">今天还没有翻好友空间。她刷一次 <code>qzone({action:"feeds"})</code> 或 <code>qzone({action:"list", scope:"friends"})</code>，这里就会出现文字、图片和评论状态。<br/><span class="muted">注：这里是她能读到的「好友说说」；QQ 空间「好友爱看」视频流板块 SnowLuma 没有接口，读不到。</span></p>'}
    </section>
  `;

  const covers=[...host.querySelectorAll('.js-bili-cover')];
  const refreshCount=()=>{
    const count=host.querySelector('#biliLoadedCovers');
    if(count)count.textContent=covers.filter(img=>img.naturalWidth>0).length+' 张';
  };
  for(const img of covers){
    const unavailable=()=>{
      const label=document.createElement('small');
      label.className='muted';
      label.textContent='封面暂不可用，可点击标题查看视频';
      (img.closest('a')||img).replaceWith(label);
    };
    img.addEventListener('error',unavailable,{once:true});
    img.addEventListener('load',refreshCount,{once:true});
    if(img.complete&&!img.naturalWidth)unavailable();
  }
  refreshCount();
  const btn = host.querySelector('#biliTodayReload');
  if (btn) btn.addEventListener('click', () => renderBiliToday(host));
  host.querySelectorAll('.js-thread').forEach((b) => b.addEventListener('click', () => openThread(host, b.dataset.tid, b)));
}
