import { api } from '../api.js';
import { esc, fmtTime, toast } from '../ui.js';

const READ = ['status', 'bonds', 'lobby', 'record', 'receipts', 'social', 'week', 'room', 'album', 'events', 'visits', 'visit_lines', 'jingyu', 'look'];
const WRITE = ['act', 'play', 'visit', 'goto', 'signup_cancel', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'consent', 'card', 'photo_rate', 'look_update'];
// 会花钱的动作在控制台要二次确认，避免误点烧掉额度。
const SPEND = new Set(['act', 'play', 'visit', 'goto', 'photo', 'song', 'social_do', 'jingyu_do', 'phone_send', 'agency', 'bless', 'card']);

function pretty(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export async function renderTown(host) {
  const ov = await api.get('/api/town/overview');
  const bridge = ov.bridge || {};
  const town = ov.status?.ok === false ? null : (ov.status?.town || ov.status || null);
  const statusLine = ov.enabled
    ? (ov.status?.ok === false ? '<span class="pill err"><i></i>小镇接口失败</span>' : '<span class="pill ok"><i></i>小镇已启用</span>')
    : '<span class="pill warn"><i></i>小镇未启用</span>';

  host.innerHTML = `
    <section class="grid-3">
      <div class="card">
        <div class="card-head"><h3>开关与桥接</h3>${statusLine}</div>
        <div class="list">
          <div class="list-item"><span>桥接进程</span><b>${bridge.running ? '运行中' : '未运行'}</b></div>
          <div class="list-item"><span>小镇名</span><b>${esc(bridge.townName || '—')}</b></div>
          <div class="list-item"><span>最近一轮</span><b>${bridge.lastTurnAt ? fmtTime(bridge.lastTurnAt) : '—'}</b></div>
          <div class="list-item"><span>最近错误</span><b>${esc(bridge.lastError || '无')}</b></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3>接口可用面</h3><span class="tag">${(ov.actions?.read || []).length} 读 / ${(ov.actions?.write || []).length} 写</span></div>
        <p class="muted">只读：${esc((ov.actions?.read || []).join(' · ') || '—')}</p>
        <p class="muted">会改状态/花钱：${esc((ov.actions?.write || []).join(' · ') || '—')}</p>
        <p class="muted">不在网关里（要主聊天插件工具）：${esc((ov.actions?.blocked || []).join(' · ') || '—')}</p>
      </div>
      <div class="card">
        <div class="card-head"><h3>小镇实时状态</h3><span class="tag static">/status</span></div>
        <pre class="preview" style="max-height:220px;overflow:auto">${esc(ov.error ? pretty(ov.error) : pretty(town))}</pre>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>快速调用（只读）</h3>
        <span class="tag">结果在下方显示</span>
      </div>
      <div class="row">
        ${READ.filter((a) => a !== 'status').map((a) => `<button class="btn ghost sm js-town-call" data-action="${esc(a)}">${esc(a)}</button>`).join('')}
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>提交动作（会改状态/花钱）</h3><span class="tag dynamic">二次确认</span></div>
        <div class="field-stack">
          <label>动作</label>
          <select id="townAct">${WRITE.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}</select>
          <label>参数（JSON，可空；act 可写 {"do":"...","..."} 或 {"world":{...}}）</label>
          <textarea id="townArgs" rows="5" placeholder='{"page":1}'></textarea>
        </div>
        <div class="row" style="margin-top:10px">
          <button id="townSubmit" class="btn sm">提交</button>
          <span class="muted">失败会显示 code / error / hint。</span>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>调用结果</h3><button id="townClear" class="btn ghost sm">清空</button></div>
        <pre id="townOut" class="preview" style="min-height:180px;max-height:420px;overflow:auto">—</pre>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>最近调用（data/logs/town-tool.jsonl）</h3>
        <button id="townReload" class="btn ghost sm">刷新</button>
      </div>
      <div class="list">
        ${(ov.log || []).length ? ov.log.map((r) => `
          <div class="list-item">
            <span><b>${esc(r.action || '—')}</b> <small class="muted">${r.at ? fmtTime(Date.parse(r.at)) : ''}</small></span>
            <span><span class="pill ${r.ok ? 'ok' : 'err'}"><i></i>${r.ok ? 'ok' : esc(r.code || 'fail')}</span> <small class="muted">${Number(r.ms || 0)}ms</small></span>
          </div>`).join('') : '<div class="list-item"><span class="muted">还没有调用记录。</span></div>'}
      </div>
    </section>`;

  const out = host.querySelector('#townOut');
  const show = (v) => { out.textContent = pretty(v); };

  async function call(action, args = {}, { confirmSpend = false } = {}) {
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
    btn.addEventListener('click', () => call(btn.dataset.action, {}));
  });

  host.querySelector('#townSubmit')?.addEventListener('click', () => {
    const action = host.querySelector('#townAct').value;
    const raw = host.querySelector('#townArgs').value.trim();
    let args = {};
    if (raw) {
      try { args = JSON.parse(raw); } catch { toast('参数不是合法 JSON', true); return; }
    }
    call(action, args, { confirmSpend: true });
  });

  host.querySelector('#townClear')?.addEventListener('click', () => show('—'));
  host.querySelector('#townReload')?.addEventListener('click', () => { window.location.reload(); });
}
