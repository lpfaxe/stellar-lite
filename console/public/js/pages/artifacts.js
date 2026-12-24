import { api } from '../api.js';
import { confirmDialog, esc, fmtBytes, fmtTime, toast } from '../ui.js';

const DELIVERY_LABEL = { sending: '发送中', pending: '待核对', confirmed: '已确认送达', failed: '未确认送达' };
const DELIVERY_TONE = { sending: 'warn', pending: 'warn', confirmed: 'ok', failed: 'err' };

function statusPill(status) {
  return `<span class="pill ${DELIVERY_TONE[status] || ''}"><i></i>${esc(DELIVERY_LABEL[status] || status || '未知')}</span>`;
}

function renderDelivery(d, a) {
  const pending = d.status === 'pending';
  return `
    <div class="list-item" style="align-items:flex-start;gap:12px;flex-wrap:wrap">
      <div style="flex:1;min-width:220px">
        <div><b>版本 ${esc(d.version)}</b> · ${statusPill(d.status)} <span class="tag">${esc(d.principal || 'owner')}</span></div>
        <div class="muted" style="font-size:12px;margin-top:4px">${esc(fmtTime(Date.parse(d.updated_at || d.created_at)))} · 投递 ${esc(d.delivery_id || '')}</div>
        ${d.error_code ? `<div class="muted" style="font-size:12px;margin-top:4px">${esc(d.error_code)}${d.error_summary ? ` · ${esc(d.error_summary)}` : ''}</div>` : ''}
        ${d.receipt?.file_id ? `<div class="muted" style="font-size:12px;margin-top:4px">OneBot 回执 file_id：${esc(d.receipt.file_id)}</div>` : ''}
        ${d.resolution ? `<div class="muted" style="font-size:12px;margin-top:4px">主人核对：${esc(d.resolution)}${d.resolved_at ? ` · ${esc(fmtTime(Date.parse(d.resolved_at)))}` : ''}</div>` : ''}
        ${pending ? '<div class="muted" style="font-size:12px;margin-top:4px">结果不确定时不自动重发。请先确认是否收到，再选择下面的处理。</div>' : ''}
      </div>
      ${pending ? `<div class="row" style="gap:6px;flex-wrap:wrap">
        <button type="button" class="btn sm js-delivery-resolve" data-delivery="${esc(d.delivery_id)}" data-decision="confirmed" data-name="${esc(a.filename)}">已收到，确认送达</button>
        <button type="button" class="btn ghost sm js-delivery-resolve" data-delivery="${esc(d.delivery_id)}" data-decision="failed" data-name="${esc(a.filename)}">没收到，标记失败</button>
      </div>` : ''}
    </div>`;
}

export async function renderArtifacts(host, { getIdentity } = {}) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  const data = await api.get('/api/artifacts');
  const items = Array.isArray(data.artifacts) ? data.artifacts : [];
  const pendingCount = items.reduce((n, a) => n + (a.deliveries || []).filter((d) => d.status === 'pending').length, 0);
  const totalVersions = items.reduce((n, a) => n + (a.versions || []).length, 0);
  host.innerHTML = `
    <section class="grid-3">
      <div class="card">
        <div class="card-head"><h3>办公产物</h3><span class="pill ${pendingCount ? 'warn' : 'ok'}"><i></i>${pendingCount ? `待核对 ${pendingCount}` : '交付可核对'}</span></div>
        <div class="list">
          <div class="list-item"><span>产物数量</span><b>${esc(items.length)}</b></div>
          <div class="list-item"><span>全部版本</span><b>${esc(totalVersions)}</b></div>
        </div>
        <div class="row" style="margin-top:12px"><button id="artifactReload" type="button" class="btn ghost sm">刷新</button></div>
      </div>
      <div class="card span-2">
        <div class="card-head"><h3>受管交付，不碰任意路径</h3><span class="tag">office · qq send_file</span></div>
        <p class="muted">${esc(selfName)} 通过 office 工具生成真实 Excel（.xlsx）、Word（.docx）和 PowerPoint（.pptx）文件；每次修改另存新版本，旧版字节保持不变。模型发送时只引用产物编号与版本，不能指定本机路径。你可以在这里下载历史版本；不确定是否送达的投递必须由你核对，不会自动重发这个版本。</p>
        <p class="muted">结构与回读校验可以自动完成；是否在你的真实 Office / WPS 里排版无误，仍需你打开查看。</p>
      </div>
    </section>
    <section class="card">
      <div class="card-head"><h3>产物与版本（${esc(items.length)}）</h3><span class="tag">按最新创建时间排序</span></div>
      ${items.length ? items.map((a) => {
        const versions = [...(a.versions || [])].sort((x, y) => Number(y.version) - Number(x.version));
        const deliveries = [...(a.deliveries || [])].sort((x, y) => String(y.created_at || '').localeCompare(String(x.created_at || '')));
        const checks = a.verification?.checks || {};
        return `
        <article class="card" style="margin-top:12px">
          <div class="card-head"><h3>${esc(a.title || a.filename)}</h3><span class="pill ok"><i></i>v${esc(a.version)} · 当前版本</span></div>
          <div class="muted" style="font-size:12px;word-break:break-all">${esc(a.artifact_id)} · ${esc(a.template)} v${esc(a.template_version)} · ${esc(fmtBytes(a.bytes))} · 创建于 ${esc(fmtTime(Date.parse(a.created_at)))}</div>
          <div class="list" style="margin-top:10px">
            <div class="list-item"><span>最新校验</span><b>${checks.package === true && checks.reopened === true ? '包结构与重开回读通过' : '尚无完整校验标记'}</b></div>
            <div class="list-item"><span>视觉验收</span><b>${checks.visual_review === 'passed' ? '已记录通过' : '未进行真实 Office / WPS 视觉验收'}</b></div>
            <div class="list-item"><span>SHA-256</span><b style="font-family:monospace;font-size:11px;word-break:break-all">${esc(a.sha256)}</b></div>
          </div>
          ${(a.warnings || []).map((w) => `<p class="muted" style="margin-top:8px">提示：${esc(w)}</p>`).join('')}
          <div style="margin-top:12px"><b>历史版本与下载</b></div>
          <div class="list">
            ${versions.map((v) => `
              <div class="list-item" style="gap:10px;flex-wrap:wrap">
                <div style="flex:1;min-width:220px"><b>v${esc(v.version)}</b> · ${esc(v.filename)} <span class="muted">${esc(fmtBytes(v.bytes))} · ${esc(fmtTime(Date.parse(v.created_at)))}</span></div>
                <a class="btn ghost sm" href="/api/artifacts/${encodeURIComponent(a.artifact_id)}/download?version=${encodeURIComponent(v.version)}" download>下载 v${esc(v.version)}</a>
              </div>`).join('')}
          </div>
          <div style="margin-top:12px"><b>主人私聊文件投递</b></div>
          <div class="list">
            ${deliveries.length ? deliveries.map((d) => renderDelivery(d, a)).join('') : '<div class="list-item"><span class="muted">尚无文件投递记录。</span></div>'}
          </div>
        </article>`;
      }).join('') : `<div class="list-item"><span class="muted">还没有受管办公产物。当 ${esc(selfName)} 被明确委托制作表格、文档或演示稿时，她可以用 office.create 生成，再用 qq.send_file 交付到主人私聊；完成后会出现在这里。</span></div>`}
    </section>`;

  host.querySelector('#artifactReload')?.addEventListener('click', () => renderArtifacts(host));
  host.querySelectorAll('.js-delivery-resolve').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const decision = btn.dataset.decision;
      const deliveryId = btn.dataset.delivery;
      const name = btn.dataset.name || '这份文件';
      const confirmed = decision === 'confirmed';
      const ok = await confirmDialog({
        title: confirmed ? `确认已收到「${name}」？` : `确认没有收到「${name}」？`,
        message: confirmed ? '只记录你已核对收到，不会再次发送。' : '会把这次投递记为未确认送达。这个版本不会被自动重发。',
        confirmText: confirmed ? '已收到' : '没收到',
        danger: !confirmed,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await api.post(`/api/artifacts/deliveries/${encodeURIComponent(deliveryId)}/resolve`, { decision });
        toast('已记录你的核对结果');
        await renderArtifacts(host);
      } catch (err) {
        toast(err?.message || '保存核对结果失败', true);
        btn.disabled = false;
      }
    });
  });
}
