import { api } from '../api.js';
import { esc, fmtTime, toast } from '../ui.js';

export async function renderOps(host) {
  const [logsRes, backupsRes, rawCfgRes] = await Promise.all([
    api.get('/api/logs?channel=brain&limit=60'),
    api.get('/api/backups'),
    api.get('/api/ops/raw-config'),
  ]);

  const rows = logsRes.rows || [];
  const snapshots = backupsRes.snapshots || [];

  host.innerHTML = `
    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>快照备份、一键恢复与自动留痕</h3>
          <button id="bkCreate" class="btn sm">创建完整快照</button>
        </div>
        <p class="muted" style="margin-bottom:10px">恢复快照前会自动为当前状态先留存一份保护快照。</p>
        <div class="list">
          ${snapshots.map((s) => `
            <div class="list-item">
              <span><b>${esc(s.name)}</b><br><small class="muted">${fmtTime(s.at)} · ${esc((s.files || []).join(', '))}</small></span>
              <div class="row">
                <button class="btn ghost sm js-bk-restore" data-name="${esc(s.name)}">恢复</button>
                <button class="btn danger sm js-bk-del" data-name="${esc(s.name)}">删除</button>
              </div>
            </div>`).join('') || '<p class="muted">暂无快照</p>'}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>从原 Stellar 只读导入数据副本</h3></div>
        <p class="muted">只读复制旧版 Stellar（<code>~/.dsh/stellar/</code> 与 <code>stellar/</code>）中的角色卡、<code>memory.db</code>、表情包、黑话与通讯录副本到 <code>stellar-lite/data/</code>，<b>绝不修改原项目任何文件</b>。</p>
        <div class="row" style="margin-top:12px">
          <button id="opsImport" class="btn sm">一键只读导入副本</button>
        </div>
        <pre id="importOut" class="preview" style="margin-top:12px;display:none"></pre>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>系统体检与瘦身（SQLite WAL 回收 / 旧会话与备份清理）</h3>
          <small class="muted">压缩并检查 <code>memory.db</code> / <code>work-ledger.db</code> / <code>initiative.db</code>，清理超 30 天非核心旧会话与超量编辑备份。</small>
        </div>
        <div class="row">
          <button id="opsHkPreview" class="btn ghost sm" type="button">预览体检（不删除）</button>
          <button id="opsHkRun" class="btn sm" type="button">执行瘦身</button>
        </div>
      </div>
      <pre id="hkOut" class="preview" style="display:none"></pre>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>高级配置 JSON 编辑器（自动保护已脱敏密钥不覆盖）</h3>
        <button id="rawCfgSave" class="btn sm">保存 JSON 配置</button>
      </div>
      <textarea id="rawCfgEdit" class="code" rows="12">${esc(JSON.stringify(rawCfgRes.config || {}, null, 2))}</textarea>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>运行日志</h3>
        <div class="row">
          <select id="logChan" style="width:auto">
            <option value="brain">brain（大脑与模型）</option>
            <option value="tools">tools（工具执行）</option>
            <option value="triggers">triggers（触发与队列）</option>
            <option value="audit">audit（安全审计）</option>
          </select>
          <input id="logFilter" placeholder="过滤关键字" style="max-width:180px">
          <button id="logLoad" class="btn ghost sm">查询</button>
        </div>
      </div>
      <pre id="logPre" class="preview">${esc(rows.map((r) => JSON.stringify(r)).join('\n') || '暂无日志')}</pre>
    </section>
  `;

  document.getElementById('bkCreate')?.addEventListener('click', async () => {
    const r = await api.post('/api/backups/create', {});
    toast(`已创建快照：${r.name}`);
    await renderOps(host);
  });

  host.querySelectorAll('.js-bk-restore').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.name;
      if (!confirm(`确定将配置、安全边界与记忆库恢复到快照 ${name}？（当前状态会先自动备份）`)) return;
      try {
        const r = await api.post('/api/backups/restore', { name, confirm: name });
        toast(`已恢复 ${r.restoredName}（保护快照：${r.preBackup}）`);
        await renderOps(host);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-bk-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.name;
      if (!confirm(`确定删除快照 ${name}？`)) return;
      await api.post('/api/backups/delete', { name, confirm: name });
      toast('快照已删除');
      await renderOps(host);
    });
  });

  document.getElementById('rawCfgSave')?.addEventListener('click', async () => {
    try {
      const parsed = JSON.parse(document.getElementById('rawCfgEdit').value);
      const r = await api.post('/api/ops/raw-config', { config: parsed });
      document.getElementById('rawCfgEdit').value = JSON.stringify(r.config || {}, null, 2);
      toast('高级配置已保存并热生效');
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('opsImport')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/import-stellar', {});
      const pre = document.getElementById('importOut');
      pre.style.display = 'block';
      pre.textContent = JSON.stringify(r, null, 2);
      toast(`导入完成（成功 ${r.imported?.length || 0} 项）`);
    } catch (err) { toast(err.message, true); }
  });

  const runHk = async (dryRun) => {
    try {
      const r = await api.post('/api/ops/housekeeping', { dryRun });
      const pre = document.getElementById('hkOut');
      pre.style.display = 'block';
      pre.textContent = JSON.stringify(r, null, 2);
      const mb = (Number(r.totalReclaimedBytes || 0) / 1048576).toFixed(2);
      toast(dryRun ? `体检预览完成：预计可回收 ${mb} MB` : `瘦身完成：已回收 ${mb} MB`);
    } catch (err) { toast(err.message, true); }
  };
  document.getElementById('opsHkPreview')?.addEventListener('click', () => runHk(true));
  document.getElementById('opsHkRun')?.addEventListener('click', () => runHk(false));

  document.getElementById('logLoad')?.addEventListener('click', async () => {
    const ch = document.getElementById('logChan').value;
    const q = document.getElementById('logFilter').value;
    const r = await api.get(`/api/logs?channel=${encodeURIComponent(ch)}&q=${encodeURIComponent(q)}&limit=80`);
    document.getElementById('logPre').textContent = (r.rows || []).map((x) => JSON.stringify(x)).join('\n') || '无匹配日志';
  });
}
