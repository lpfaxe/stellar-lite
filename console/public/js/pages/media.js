import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

function ratioText(u, max) {
  if (!max) return '0%';
  return `${Math.min(100, Math.round((u / max) * 100))}%`;
}

export async function renderMedia(host) {
  const d = await api.get('/api/media/images');
  const files = d.files || [];
  const pct = d.maxBytes ? Math.min(100, (d.bytes / d.maxBytes) * 100) : 0;
  const over = d.maxBytes && d.bytes >= d.maxBytes;

  host.innerHTML = `
    <section class="grid-3">
      <div class="card">
        <div class="card-head"><h3>图片夹用量</h3><span class="pill ${over ? 'err' : 'ok'}"><i></i>${esc(ratioText(d.bytes, d.maxBytes))}</span></div>
        <div class="bar-track" style="margin:10px 0">
          <div class="bar-fill" style="width:${pct}%"></div>
        </div>
        <div class="list">
          <div class="list-item"><span>已用</span><b>${esc(fmtBytes(d.bytes))} / ${esc(fmtBytes(d.maxBytes))}</b></div>
          <div class="list-item"><span>张数</span><b>${esc(d.count ?? files.length)}</b></div>
        </div>
      </div>
      <div class="card span-2">
        <div class="card-head"><h3>目录</h3><span class="tag">data/characters/…/images</span></div>
        <p class="muted" style="word-break:break-all">${esc(d.dir || '')}</p>
        <p class="muted">上限由 data/config.json 的 images.maxBytes 控制（默认 256MB）。超限保存会明确失败并给 hint，不会静默丢图。</p>
        <div class="row">
          <button id="mediaReload" class="btn ghost sm">刷新</button>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>图片（${esc(files.length)}）</h3><span class="tag">点开看原图</span></div>
      <div class="grid-3" id="mediaGrid">
        ${files.length ? files.map((f) => `
          <div class="card" style="padding:10px">
            <a href="/api/media/images/file?name=${encodeURIComponent(f.name)}" target="_blank" rel="noopener">
              <img src="/api/media/images/file?name=${encodeURIComponent(f.name)}" alt="${esc(f.name)}" loading="lazy"
                   style="width:100%;height:150px;object-fit:cover;border-radius:8px;border:1px solid var(--border);background:var(--card-2)">
            </a>
            <div style="margin-top:8px;font-size:12px;word-break:break-all"><b>${esc(f.name)}</b></div>
            <div class="muted" style="font-size:11px">${esc(fmtBytes(f.bytes))} · ${esc(fmtTime(Date.parse(f.mtime)))}</div>
            <div class="row" style="margin-top:6px">
              <button class="btn danger sm js-img-del" data-name="${esc(f.name)}">删除</button>
            </div>
          </div>`).join('') : '<div class="list-item"><span class="muted">图片夹还是空的。她可以用 media 工具 image_save 存图，或 webimg_search 下载时自动存。</span></div>'}
      </div>
    </section>`;

  host.querySelector('#mediaReload')?.addEventListener('click', () => renderMedia(host));

  host.querySelectorAll('.js-img-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.name;
      if (!window.confirm(`删除 ${name}？删了就找不回来了。`)) return;
      btn.disabled = true;
      try {
        const r = await api.post('/api/media/images/delete', { name });
        if (r?.ok === false) { toast(r.error || '删除失败', true); btn.disabled = false; return; }
        toast('已删除');
        renderMedia(host);
      } catch (e) {
        toast(e?.message || '删除失败', true);
        btn.disabled = false;
      }
    });
  });
}
