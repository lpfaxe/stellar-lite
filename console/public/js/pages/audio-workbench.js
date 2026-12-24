import { api } from '../api.js';
import { esc, fmtBytes, toast, confirmDialog } from '../ui.js';

const STAGE_TEXT = { queued: '排队中', extract: '抽取音轨', acoustics: '声学测量', transcribe: '本地转写', speakers: '匿名说话人分段', events: '音效 / 声景', frames: '抽取画面', yamnet: 'YAMNet 搜声', 'yamnet-search': 'YAMNet 搜声', clap: 'CLAP 搜声', 'clap-search': 'CLAP 搜声', separate: 'HTDemucs 分离', done: '完成', failed: '失败' };
const STATUS_TEXT = { imported: '待分析', analyzing: '分析中', ready: '就绪', partial: '部分完成', failed: '失败' };

function fmtClock(sec) {
  const s = Math.max(0, Number(sec) || 0); const whole = Math.floor(s);
  const h = Math.floor(whole / 3600); const m = Math.floor((whole % 3600) / 60); const ss = whole % 60;
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
}
function statusClass(status) { return status === 'ready' ? 'ok' : status === 'failed' ? 'err' : status === 'partial' ? 'warn' : 'muted'; }
function ensureCss() {
  if (document.getElementById('awStyles')) return;
  const link = document.createElement('link'); link.id = 'awStyles'; link.rel = 'stylesheet'; link.href = '/audio-workbench.css';
  document.head.appendChild(link);
}
function chip(label, ok, hint) {
  return '<span class="aw-chip ' + (ok ? 'is-ok' : 'is-miss') + '"' + (hint ? ' title="' + esc(hint) + '"' : '') + '><i></i>' + esc(label) + '</span>';
}

export async function renderAudioWorkbench(view, ctx = {}) {
  ensureCss();
  view.innerHTML = '<div class="aw-root"><div class="card aw-empty"><h3>正在加载音频证据工作台</h3><p class="aw-help">读取本角色的录音库与本地能力…</p></div></div>';
  let status; let listing;
  try { [status, listing] = await Promise.all([api.get('/api/audio-workbench/status'), api.get('/api/audio-workbench/recordings')]); }
  catch (err) {
    view.innerHTML = '<div class="aw-root"><div class="card aw-empty"><h3>音频工作台暂时不可用</h3><p class="aw-help">' + esc(err?.message || String(err)) + '</p><button type="button" class="btn sm" id="awRetry">重试</button></div></div>';
    view.querySelector('#awRetry')?.addEventListener('click', () => { if (ctx.openPage) ctx.openPage('audio'); });
    return;
  }
  if (ctx.isCurrent && !ctx.isCurrent()) return;

  const state = { status, list: listing.recordings || [], detail: null, selectedId: null, activeJob: null, timer: null, destroyed: false, uploading: false, seq: 0, resume: null };
  const caps = status.capabilities || {};
  const yamReady = Boolean(caps.search?.yamnet?.available);
  const clapReady = Boolean(caps.search?.clap?.available);
  const searchReady = Boolean(yamReady && clapReady);
  const sepReady = Boolean(caps.separation?.htdemucs?.available);
  const speakerReady = Boolean(caps.speakers?.available);
  const chipHtml = [
    chip('ffmpeg 解码 ' + (caps.ffmpeg?.available ? '就绪' : '不可用'), Boolean(caps.ffmpeg?.available), caps.ffmpeg?.version || ''),
    chip('托管转写 ' + (caps.asr?.available ? '就绪' : '未就绪'), Boolean(caps.asr?.available), caps.asr?.label || ''),
    chip('音效/声景 ' + (caps.events?.available ? '就绪' : '不可用'), Boolean(caps.events?.available), caps.events?.note || ''),
    chip('搜声/分轨 ' + ((searchReady && sepReady) ? '就绪' : '按需模型'), Boolean(searchReady && sepReady), '按需模型在模型管理/文档中列出，未配置时核心转写与回听仍可用'),
    chip('匿名说话人 ' + (speakerReady ? '可配置' : '未启用'), speakerReady, speakerReady ? '模型已就绪，按需接入分段' : '将清晰降级，不推断身份'),
  ].join('');
  const root = document.createElement('div'); root.className = 'aw-root';
  root.innerHTML =
    '<section class="card aw-hero"><div class="aw-hero-copy"><div class="aw-eyebrow">EVIDENCE · LISTEN BACK</div><h2>音频证据工作台</h2><p>把录音或带音轨的视频留在本角色本机，按同一条时间轴对照转写、响度与停顿、音高估计、声音事件和画面关键帧。点击时间回听原声，再提出自己的判断。</p></div><div class="aw-hero-side"><div class="aw-chiprow">' + chipHtml + '</div><div class="aw-rule"></div><div class="aw-limit">每角色独立录音库 · 单文件 ≤ ' + esc(fmtBytes(status.limits?.maxUploadBytes || 0)) + ' · 时长 ≤ ' + esc(fmtClock(status.limits?.maxDurationSec || 0)) + ' · 默认使用现有 SenseVoice / 8792 / ffmpeg，不自动下载模型</div><div class="aw-actions"><button type="button" class="btn ghost sm" id="awRefresh">刷新录音库</button></div></div></section>' +
    '<div class="aw-layout"><aside class="card aw-side"><div class="card-head"><h3>本机录音库</h3><span class="aw-side-count" id="awCount">' + state.list.length + '</span></div><div class="aw-uploadrow"><button type="button" class="btn sm" id="awPick">导入音频 / 视频</button><input id="awFile" type="file" class="aw-hidden" accept="audio/*,video/*,.mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,.wma,.amr,.mp4,.mov,.mkv,.webm,.m4v,.avi"></div><div class="aw-uploadhint">文件通过本机控制台上传并落到当前角色的数据目录；不发送给外部服务。</div><div class="aw-log" id="awLog" hidden></div><div class="aw-list" id="awList"></div></aside><main class="aw-main" id="awMain"></main></div>';
  view.innerHTML = ''; view.appendChild(root);

  const $ = (sel) => root.querySelector(sel);
  const main = () => root.querySelector('#awMain');
  const logEl = () => root.querySelector('#awLog');
  function setLog(msg, error) { const el = logEl(); if (!el) return; el.hidden = !msg; el.textContent = String(msg || ''); el.style.color = error ? 'var(--danger)' : ''; }
  function clearTimer() { if (state.timer) { clearTimeout(state.timer); state.timer = null; } }

  function renderList() {
    const host = $('#awList'); if (!host) return;
    const count = $('#awCount'); if (count) count.textContent = String(state.list.length);
    host.innerHTML = state.list.length ? state.list.map((r) => {
      const active = r.id === state.selectedId ? ' is-active' : '';
      const cls = statusClass(r.status); const st = STATUS_TEXT[r.status] || r.status || '';
      return '<button type="button" class="aw-item' + active + '" data-aw-rec="' + esc(r.id) + '"><span class="aw-item-top"><span class="aw-item-name">' + esc(r.title || r.originalName || '未命名') + '</span><span class="pill ' + cls + '"><i></i>' + esc(st) + '</span></span><span class="aw-item-meta">' + (r.hasVideo ? '视频' : '音频') + ' · ' + fmtClock(r.durationSec) + ' · ' + esc(fmtBytes(r.sizeBytes)) + '</span>' + (r.error ? '<span class="aw-item-meta">' + esc(r.error) + '</span>' : '') + '</button>';
    }).join('') : '<div class="aw-empty-list">还没有录音。导入一段音频或带音轨视频开始；分析后原声会一直保留在本角色库中。</div>';
  }

  function readOnlySegs(segs) {
    return (segs || []).map((s) => '<div class="aw-seg-read"><button type="button" class="aw-time" data-aw-seek="' + Number(s.startSec).toFixed(3) + '" title="点击回听这一段">' + fmtClock(s.startSec) + '</button><span class="aw-seg-text aw-orig">' + esc(s.text) + '</span></div>').join('') || '<div class="aw-notice">原稿为空</div>';
  }

  function evidenceHtml(d) {
    const ev = d.evidence; if (!ev) {
      return '<div class="aw-notice" style="margin-top:12px">还没有证据。点击“开始分析”后，工作台会抽取音轨、做声学测量、调用本地托管 SenseVoice 与 8792 事件/声景 Worker（较慢），有视频时再抽关键帧。</div>';
    }
    const ac = ev.acoustics || {}; const sum = ac.summary || {}; const events = ev.events || []; const captions = ev.captions || []; const visual = ev.visual || {};
    const transcriptCount = (d.transcript?.revised || []).length; const trRun = ev.runs?.transcript || {};
    const trText = trRun.ok ? transcriptCount + ' 段' : (transcriptCount ? transcriptCount + ' 段（部分）' : '未完成');
    let h = '<section class="aw-section"><h3>证据快照</h3><div class="aw-grid">' +
      '<div class="aw-stat"><b>' + esc(trText) + '</b><span>转写' + (trRun.model ? ' · ' + esc(trRun.model) : (trRun.provider ? ' · ' + esc(trRun.provider) : '')) + '</span></div>' +
      '<div class="aw-stat"><b>' + (Number.isFinite(Number(sum.meanRmsDb)) ? Number(sum.meanRmsDb).toFixed(1) + ' dBFS' : '—') + '</b><span>平均 RMS（非 LUFS）</span></div>' +
      '<div class="aw-stat"><b>' + (Number.isFinite(Number(sum.peakDb)) ? Number(sum.peakDb).toFixed(1) + ' dBFS' : '—') + '</b><span>采样峰值</span></div>' +
      '<div class="aw-stat"><b>' + (sum.silenceCount || 0) + ' 段 · ' + Number(sum.silenceSec || 0).toFixed(2) + 's</b><span>静音（阈值 ' + esc(ac.thresholds?.silenceThresholdDb ?? -38) + ' dBFS，至少 ' + esc(ac.thresholds?.minSilenceSec ?? 0.35) + 's）</span></div>' +
      '<div class="aw-stat"><b>' + (sum.pitchMedianHz == null ? '—' : esc(sum.pitchMedianHz) + ' Hz') + '</b><span>音高中位 · 粗估（' + esc(sum.pitchFrames || 0) + ' 帧）</span></div>' +
      '<div class="aw-stat"><b>' + events.length + ' 个</b><span>CED 音效事件' + (ev.runs?.events?.skipped ? ' · 本次未运行' : '') + '</span></div>' +
      '</div><p class="aw-help">响度是 16 kHz 单声道 PCM 的 RMS dBFS，不是 LUFS。音高由自相关粗估：单音/清楚语音较可靠，噪声与复音只作线索。</p>';
    if (ev.warnings && ev.warnings.length) {
      h += '<div class="aw-warn"><b>证据有缺口：</b><ul>' + ev.warnings.map((w) => '<li>' + esc(w.message || w.code || w) + '</li>').join('') + '</ul></div>';
    }
    const sp = ev.speakers || {};
    if (sp.status === 'ready' && Array.isArray(sp.segments) && sp.segments.length) {
      h += '<div class="aw-notice">匿名说话人（模型估计，不证明身份）：' + esc(sp.reason || sp.note || '') + '</div><div class="aw-eventlist">' + sp.segments.map((sg) => '<button type="button" class="aw-event" data-aw-seek="' + Number(sg.startSec || 0).toFixed(3) + '" title="点击回听这个说话人区间"><span>' + fmtClock(sg.startSec) + ' → ' + fmtClock(sg.endSec) + '</span><b>说话人 ' + esc(sg.speaker) + ' · 不确定</b><em>' + (sg.confidence == null ? '模型估计' : 'score ' + Number(sg.confidence).toFixed(2)) + '</em></button>').join('') + '</div>';
    } else {
      h += '<div class="aw-notice">匿名说话人：' + esc(sp.reason || sp.note || (sp.status === 'unavailable' ? '模型未就绪；当前不区分说话人，不推断身份。' : '尚未分段。')) + '</div>';
    }
    h += '<div class="aw-section"><h4>声音事件</h4>';
    if (!events.length && !captions.length) h += '<div class="aw-notice">' + (ev.runs?.events?.skipped ? '本次未运行事件/声景分析。' : (ev.runs?.events?.ok === false ? '事件/声景分析没有成功；具体原因见上方警告。' : '这次分析没有检出显著声音事件，也没有声景描述。')) + '</div>';
    if (events.length) h += '<div class="aw-eventlist">' + events.map((e) => '<button type="button" class="aw-event" data-aw-seek="' + Number(e.peakSec || 0).toFixed(3) + '" title="点击回听事件附近"><span>' + fmtClock(e.startSec) + ' → ' + fmtClock(e.endSec) + '</span><b>' + esc(e.labelZh || e.label || '事件') + '</b><em>' + Math.round(Number(e.maxScore || 0) * 100) + '% · ' + esc(e.confidence || '') + '</em></button>').join('') + '</div><p class="aw-help">分数是模型输出，不是概率；事件标签与位置应回听核对。</p>';
    if (captions.length) { for (const c of captions) h += '<div class="aw-caption"><b>' + fmtClock(c.startSec) + '–' + fmtClock(c.endSec) + ' · ' + esc(c.model || '模型描述') + '</b>' + esc(c.text || '') + '</div>'; h += '<p class="aw-help">声景描述由模型生成，只作线索，不是确定事实。</p>'; }
    h += '</div>';
    if (visual.available) {
      h += '<div class="aw-section"><h4>画面关键帧</h4>';
      if (visual.keyframes && visual.keyframes.length) {
        h += '<div class="aw-framestrip">' + visual.keyframes.map((f) => '<button type="button" class="aw-frame" data-aw-seek="' + Number(f.tSec).toFixed(3) + '" title="点击跳到该画面"><img loading="lazy" src="/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/assets/' + encodeURIComponent(f.file) + '" alt="' + esc(fmtClock(f.tSec) + ' 的画面') + '"><span>' + fmtClock(f.tSec) + ' · ' + (f.reason === 'event' ? '事件附近' : '定时抽帧') + '</span></button>').join('') + '</div><p class="aw-help">点击画面会跳到对应时间。若声音事件与画面变化的先后有关，请用播放器回看确认；这里不做自动因果判断。</p>';
      } else h += '<div class="aw-notice">视频存在，但本次没有可用关键帧。' + esc(visual.error || '') + '</div>';
      h += '</div>';
    }
    h += '</section>'; return h;
  }

  function modelToolsHtml(d) {
    const ev = d.evidence || {};
    if (!ev.acoustics) return '';
    const dur = Math.max(0.01, Number(d.recording.durationSec) || 0);
    const rid = encodeURIComponent(d.recording.id);
    const busy = Boolean(state.activeJob || d.recording.status === 'analyzing');
    const yamReady = Boolean(caps.search?.yamnet?.available);
    const clapReady = Boolean(caps.search?.clap?.available);
    const sepOk = Boolean(caps.separation?.htdemucs?.available);
    let h = '<div class="aw-section aw-models"><h3>搜声与分轨 <span class="aw-muted">本地模型 · 按需触发</span></h3>';
    h += '<p class="aw-help">YAMNet 用你选的示例片段找相似声音；CLAP 用文字描述找声音。两者按余弦相似度排序，只是线索，必须回听核对。CLAP 为 10 秒窗、5 秒步进，最多扫描 30 分钟。</p>';
    h += '<div class="aw-tool"><h4>YAMNet · 示例搜声</h4><div class="aw-toolbar"><label>起 <input class="aw-input aw-time-input" id="awYStart" type="number" min="0" max="' + dur + '" step="0.1" value="0"></label><label>止 <input class="aw-input aw-time-input" id="awYEnd" type="number" min="0" max="' + dur + '" step="0.1" value="' + Math.min(dur, 1).toFixed(2) + '"></label><button type="button" class="btn ghost sm" id="awUseNowStart">用当前时间作起点</button><button type="button" class="btn ghost sm" id="awUseNowEnd">作终点</button><button type="button" class="btn sm" id="awYamnetBtn"' + ((busy || !yamReady) ? ' disabled' : '') + '>找相似片段</button></div>' + (yamReady ? '' : '<p class="aw-help">YAMNet 模型未就绪。</p>') + '</div>';
    h += '<div class="aw-tool"><h4>CLAP · 文字搜声</h4><div class="aw-toolbar"><input class="aw-input aw-query" id="awClapQuery" type="text" maxlength="300" placeholder="例如：门铃声、笑声、吉他、鸟叫"><button type="button" class="btn sm" id="awClapBtn"' + ((busy || !clapReady) ? ' disabled' : '') + '>搜索声音</button></div>' + (clapReady ? '' : '<p class="aw-help">CLAP 模型未就绪。</p>') + '</div>';
    h += '<div class="aw-tool"><h4>HTDemucs · 人声 / 伴奏分离</h4><div class="aw-toolbar"><button type="button" class="btn sm" id="awSeparateBtn"' + ((busy || !sepOk) ? ' disabled' : '') + '>生成人声 / 伴奏</button></div><p class="aw-help">CPU 上可能耗时数分钟；首版最长 900 秒。分离结果是模型估计，可能有串音。</p></div></div>';
    const searches = Array.isArray(ev.searches) ? ev.searches.slice().reverse() : [];
    if (searches.length) {
      h += '<div class="aw-results"><h4>搜索记录</h4>';
      for (const q of searches) {
        const title = q.method === 'yamnet' ? ('YAMNet · 参考 ' + fmtClock(q.reference?.startSec || 0) + '–' + fmtClock(q.reference?.endSec || 0)) : ('CLAP · “' + String(q.query || '') + '”');
        h += '<div class="aw-result"><div class="aw-result-head"><b>' + esc(title) + '</b></div>';
        if (!Array.isArray(q.results) || !q.results.length) h += '<div class="aw-notice">模型未返回匹配。</div>';
        else h += q.results.map((r) => '<button type="button" class="aw-event" data-aw-seek="' + Number(r.startSec || 0).toFixed(3) + '" title="点击回听"><span>' + fmtClock(r.startSec) + ' → ' + fmtClock(r.endSec) + '</span><b>' + esc(r.label || (q.method === 'yamnet' ? '相似片段' : 'CLAP 匹配')) + '</b><em>相似度 ' + Number(r.score || 0).toFixed(3) + '</em></button>').join('');
        h += '</div>';
      }
      h += '</div>';
    }
    const sep = ev.separation;
    if (sep && Array.isArray(sep.stems)) {
      h += '<div class="aw-separation"><h4>人声 / 伴奏分离结果</h4>';
      for (const st of sep.stems) {
        const su = st.url || ('/api/audio-workbench/recordings/' + rid + '/assets/' + encodeURIComponent(st.file || ''));
        h += '<div class="aw-stem"><div class="aw-toolbar"><b>' + esc(st.label || st.key) + '</b><a class="btn ghost sm" href="' + esc(su) + '" download>下载 WAV</a></div><audio controls preload="metadata" src="' + esc(su) + '"></audio></div>';
      }
      h += '<p class="aw-help">' + esc(sep.note || '模型分离结果是估计，可能有串音；并非源轨真值。') + '</p></div>';
    }
    return h;
  }

  function transcriptHtml(d) {
    const t = d.transcript || {}; const orig = t.original || []; const rev = t.revised == null ? orig : t.revised;
    if (!orig.length) return '<div class="aw-section"><h3>转写与校对</h3><div class="aw-notice">还没有可用转写。上方若显示缺口或警告，请按原因处理；可稍后重新分析。原声仍可回听与查看声学测量。</div></div>';
    const rid = encodeURIComponent(d.recording.id);
    const original = readOnlySegs(orig);
    const editable = rev.map((s, i) => '<div class="aw-editrow"><button type="button" class="aw-time" data-aw-seek="' + Number(s.startSec).toFixed(3) + '">' + fmtClock(s.startSec) + '</button><textarea class="aw-edit" data-idx="' + i + '" rows="2" aria-label="第 ' + (i + 1) + ' 段转写">' + esc(s.text) + '</textarea></div>').join('');
    const exportBar = '<div class="aw-toolbar"><span class="aw-muted">导出当前修订稿：</span><a class="btn ghost sm" href="/api/audio-workbench/recordings/' + rid + '/export?format=srt" download>SRT</a><a class="btn ghost sm" href="/api/audio-workbench/recordings/' + rid + '/export?format=txt" download>TXT</a><a class="btn ghost sm" href="/api/audio-workbench/recordings/' + rid + '/export?format=md" download>Markdown</a></div>';
    return '<div class="aw-section"><h3>转写与校对</h3><p class="aw-help">左侧是原始转写，只读保留；右侧修订稿保存时带上修订号，避免两个操作互相覆盖。点任意时间可回听。</p><div class="aw-columns"><div class="aw-pane"><h4>原稿 · ' + orig.length + ' 段</h4>' + original + '</div><div class="aw-pane"><h4>修订稿 · revision ' + esc(t.revision ?? 0) + '</h4><div class="aw-toolbar"><span class="aw-revision" id="awRev">未保存时请点右侧保存</span><button type="button" class="btn sm" id="awSave">保存修订</button><button type="button" class="btn ghost sm" id="awReset">恢复原稿</button></div>' + editable + '</div></div>' + exportBar + '</div>';
  }

  function detailHtml(d) {
    const rec = d.recording; const active = Boolean(state.activeJob || rec.status === 'analyzing'); const hasEv = Boolean(d.evidence && d.evidence.acoustics);
    const statusText = STATUS_TEXT[rec.status] || rec.status || '';
    let h = '<section class="card aw-detail"><div class="aw-titlebar"><div><div class="aw-eyebrow">RECORDING · 本机证据</div><h2>' + esc(rec.title || rec.originalName || '未命名录音') + '</h2><div class="aw-meta">' + esc(rec.originalName || '') + ' · ' + (rec.hasVideo ? '视频' : '音频') + ' · ' + fmtClock(rec.durationSec) + ' · ' + esc(fmtBytes(rec.sizeBytes)) + (rec.width ? ' · ' + rec.width + '×' + rec.height : '') + '</div></div><div class="aw-actions"><span class="pill ' + statusClass(rec.status) + '"><i></i>' + esc(statusText) + '</span><button type="button" class="btn ghost sm" id="awAnalyzeBtn"' + (active ? ' disabled' : '') + '>' + (active ? '任务进行中…' : (hasEv ? '重新分析' : '开始分析')) + '</button><button type="button" class="btn danger sm" id="awDeleteBtn"' + (active ? ' disabled' : '') + '>删除</button></div></div>';
    if (rec.error) h += '<div class="aw-warn">最近一次分析提示：' + esc(rec.error) + '</div>';
    h += '<div id="awJob" class="aw-job" hidden></div>';
    h += '<div class="aw-player"><' + (rec.hasVideo ? 'video' : 'audio') + ' id="awMedia" controls preload="metadata" src="' + esc(rec.mediaUrl) + '"' + (rec.hasVideo ? ' playsinline' : '') + '></' + (rec.hasVideo ? 'video' : 'audio') + '></div>';
    if (hasEv) {
      h += '<div class="aw-timeline"><div class="aw-tl-head"><strong>证据时间轴</strong><span class="aw-tl-tip">点击任意位置回听 · 圆点/段为证据线索</span></div><div class="aw-timeline-wrap"><canvas id="awCanvas" tabindex="0" role="img" aria-label="音频证据时间轴：转写、响度、音高、事件与静音"></canvas><div class="aw-playhead" id="awPlayhead"></div></div><div class="aw-axis"><span>0:00</span><span>' + fmtClock(rec.durationSec / 2) + '</span><span>' + fmtClock(rec.durationSec) + '</span></div><div class="aw-legend"><span><i class="aw-key aw-key-seg"></i>转写段</span><span><i class="aw-key aw-key-wave"></i>RMS 音量</span><span><i class="aw-key aw-key-sil"></i>静音区间</span><span><i class="aw-key aw-key-pitch"></i>音高（估计）</span><span><i class="aw-key aw-key-event"></i>声音事件</span></div><div class="aw-now">播放位置 <b id="awClock">0:00 / ' + fmtClock(rec.durationSec) + '</b></div></div>';
    }
    h += evidenceHtml(d) + modelToolsHtml(d) + transcriptHtml(d) + '</section>';
    return h;
  }

  function drawTimeline() {
    const d = state.detail; const c = root.querySelector('#awCanvas'); if (!d || !d.evidence || !d.evidence.acoustics || !c) return;
    const ac = d.evidence.acoustics; const frames = ac.frames || []; const width = Math.max(260, Math.floor(c.clientWidth || 600)); const height = 164; const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(width * dpr); c.height = Math.round(height * dpr); c.style.height = height + 'px';
    const g = c.getContext('2d'); if (!g) return; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(document.documentElement); const accent = cs.getPropertyValue('--accent').trim() || '#3694e0'; const warn = cs.getPropertyValue('--warn').trim() || '#d99b38'; const ok = cs.getPropertyValue('--ok').trim() || '#38b87c'; const muted = cs.getPropertyValue('--muted').trim() || '#7c8594'; const card = cs.getPropertyValue('--card').trim() || '#161a20'; const border = cs.getPropertyValue('--border').trim() || 'rgba(255,255,255,.08)';
    const dur = Math.max(0.01, Number(d.recording.durationSec) || 1); const xOf = (t) => Math.max(0, Math.min(width, (Number(t) || 0) / dur * width));
    g.clearRect(0, 0, width, height); g.fillStyle = card; g.fillRect(0, 0, width, height);
    g.fillStyle = warn; g.globalAlpha = 0.10;
    for (const s of (ac.silences || [])) g.fillRect(xOf(s.startSec), 0, Math.max(1, xOf(s.endSec) - xOf(s.startSec)), height);
    g.globalAlpha = 1;
    g.fillStyle = accent; g.globalAlpha = 0.82;
    for (const s of (d.transcript?.revised || [])) { const x = xOf(s.startSec); const w2 = Math.max(2, xOf(s.endSec) - x); g.fillRect(x, 9, w2, 17); }
    g.globalAlpha = 1;
    g.fillStyle = muted; g.font = '10px sans-serif'; g.textBaseline = 'top'; g.fillText('转写', 5, 13); g.fillText('音高', 5, 45); g.fillText('事件', Math.max(5, width - 32), 30);
    for (const e of (d.evidence.events || [])) { const x = xOf(e.peakSec); g.fillStyle = warn; g.globalAlpha = 0.85; g.beginPath(); g.arc(x, 37, 2.8, 0, Math.PI * 2); g.fill(); g.fillRect(x, 40, 1, 7); }
    g.globalAlpha = 1;
    const logLo = Math.log(60), logHi = Math.log(1000); const pitchTop = 56, pitchBottom = 100;
    g.fillStyle = ok;
    for (const f of frames) { if (!f || !Number.isFinite(f.pitchHz)) continue; const x = xOf(f.tSec); const y = pitchBottom - (pitchBottom - pitchTop) * Math.max(0, Math.min(1, (Math.log(Math.max(60, Math.min(1000, f.pitchHz))) - logLo) / (logHi - logLo))); g.globalAlpha = 0.85; g.fillRect(x - 1, y - 1, 2.5, 2.5); }
    g.globalAlpha = 1;
    const cols = Math.max(1, Math.round(width)); const bars = new Float32Array(cols); bars.fill(Number.NEGATIVE_INFINITY);
    for (const f of frames) { const i = Math.max(0, Math.min(cols - 1, Math.floor((Number(f.tSec) || 0) / dur * cols))); if (Number(f.rmsDb) > bars[i]) bars[i] = Number(f.rmsDb); }
    const base = height - 16; const plotH = 64; g.fillStyle = accent; g.globalAlpha = 0.48;
    for (let i = 0; i < cols; i++) { if (!Number.isFinite(bars[i])) continue; const level = Math.max(0, Math.min(1, (bars[i] + 60) / 60)); const bh = Math.max(1, level * plotH); g.fillRect(i, base - bh, 1, bh); }
    g.globalAlpha = 1; g.strokeStyle = border; g.beginPath(); g.moveTo(0, base + 1); g.lineTo(width, base + 1); g.stroke();
  }

  function syncPlayhead() {
    const d = state.detail; const media = root.querySelector('#awMedia'); const ph = root.querySelector('#awPlayhead'); const clk = root.querySelector('#awClock'); if (!d || !media) return;
    const dur = Math.max(0.01, Number(d.recording.durationSec) || 1); const t = Number(media.currentTime) || 0;
    if (ph) ph.style.left = Math.max(0, Math.min(100, t / dur * 100)) + '%';
    if (clk) clk.textContent = fmtClock(t) + ' / ' + fmtClock(dur);
  }
  function seek(t) { const media = root.querySelector('#awMedia'); if (!media) return; const dur = Number(state.detail?.recording?.durationSec) || 0; const target = Math.max(0, Math.min(Math.max(0, dur - 0.02), Number(t) || 0)); try { media.currentTime = target; } catch {} const p = media.play(); if (p && p.catch) p.catch(() => {}); syncPlayhead(); }

  function updateJobBox() {
    const el = root.querySelector('#awJob'); const job = state.activeJob; if (!el) return; if (!job) { el.hidden = true; return; }
    el.hidden = false; const p = Math.max(0, Math.min(1, Number(job.progress) || 0)); const pct = Math.round(p * 100);
    el.innerHTML = '<div><b>' + (job.kind === 'search' ? '搜声任务' : job.kind === 'separation' ? '分轨任务' : '分析任务') + '：' + esc(STAGE_TEXT[job.stage] || job.stage || STAGE_TEXT[job.status] || job.status) + '</b> · ' + pct + '%</div><div class="aw-progress"><i style="width:' + (p * 100).toFixed(1) + '%"></i></div>' + (job.status === 'failed' ? '<div>' + esc(job.error || job.errorCode || '任务失败') + '</div>' : '<div class="aw-help" style="margin:4px 0 0">分析任务在后台队列串行执行，关闭/切页不会发射新请求；进度来自服务端。</div>');
  }

  function bindDetail() {
    const d = state.detail; if (!d) return;
    const media = root.querySelector('#awMedia'); if (media) { media.addEventListener('timeupdate', syncPlayhead); media.addEventListener('loadedmetadata', syncPlayhead); media.addEventListener('ended', syncPlayhead); }
    const analyze = root.querySelector('#awAnalyzeBtn'); if (analyze) analyze.addEventListener('click', () => startAnalysisForCurrent());
    const del = root.querySelector('#awDeleteBtn'); if (del) del.addEventListener('click', deleteCurrent);
    const save = root.querySelector('#awSave'); if (save) save.addEventListener('click', saveTranscript);
    const reset = root.querySelector('#awReset'); if (reset) reset.addEventListener('click', resetTranscript);
    const ybtn = root.querySelector('#awYamnetBtn'); if (ybtn) ybtn.addEventListener('click', startYamnetSearch);
    const cbtn = root.querySelector('#awClapBtn'); if (cbtn) cbtn.addEventListener('click', startClapSearch);
    const sbtn = root.querySelector('#awSeparateBtn'); if (sbtn) sbtn.addEventListener('click', startSeparation);
    const nowS = root.querySelector('#awUseNowStart'); if (nowS) nowS.addEventListener('click', () => { const m = root.querySelector('#awMedia'); const i = root.querySelector('#awYStart'); if (m && i) i.value = (Number(m.currentTime) || 0).toFixed(2); });
    const nowE = root.querySelector('#awUseNowEnd'); if (nowE) nowE.addEventListener('click', () => { const m = root.querySelector('#awMedia'); const i = root.querySelector('#awYEnd'); if (m && i) i.value = (Number(m.currentTime) || 0).toFixed(2); });
    const canvas = root.querySelector('#awCanvas');
    if (canvas) {
      canvas.addEventListener('click', (e) => { const r = canvas.getBoundingClientRect(); const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))); seek(ratio * (Number(d.recording.durationSec) || 0)); });
      canvas.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const m = root.querySelector('#awMedia'); if (m) seek((Number(m.currentTime) || 0) + (e.key === 'ArrowRight' ? 5 : -5)); e.preventDefault(); } });
    }
    drawTimeline();
    syncPlayhead();
    updateJobBox();
    const want = state.resume; state.resume = null;
    if (want && media) { const restore = () => { try { media.currentTime = Math.max(0, Math.min(want.time, (Number(d.recording.durationSec) || 1) - 0.03)); } catch {} if (want.play) { const p = media.play(); if (p && p.catch) p.catch(() => {}); } }; if (media.readyState >= 1) restore(); else media.addEventListener('loadedmetadata', restore, { once: true }); }
  }

  function renderMain() {
    const d = state.detail;
    if (!d) { main().innerHTML = '<section class="card aw-empty"><div class="aw-eyebrow">READY WHEN YOU ARE</div><h3>从左侧开始，或导入一段录音</h3><p class="aw-help">录音导入后会自动开始分析。所有证据与修订都存在当前角色的本地库，互不共享。</p></section>'; return; }
    main().innerHTML = detailHtml(d); bindDetail();
  }

  async function reloadList() { try { const r = await api.get('/api/audio-workbench/recordings'); state.list = r.recordings || []; renderList(); } catch (err) { toast(err?.message || '刷新录音库失败', true); } }

  async function loadDetail(id) {
    const seq = ++state.seq; clearTimer();
    const oldMedia = root.querySelector('#awMedia'); const same = state.selectedId === id;
    const keep = same && oldMedia ? { time: Number(oldMedia.currentTime) || 0, play: !oldMedia.paused } : null;
    state.selectedId = id; renderList();
    let resp;
    try { resp = await api.get('/api/audio-workbench/recordings/' + encodeURIComponent(id)); }
    catch (err) { if (state.destroyed || seq !== state.seq) return; main().innerHTML = '<section class="card aw-empty"><h3>读取录音失败</h3><p class="aw-help">' + esc(err?.message || String(err)) + '</p></section>'; return; }
    if (state.destroyed || seq !== state.seq || (ctx.isCurrent && !ctx.isCurrent())) return;
    state.detail = resp; state.resume = keep;
    state.activeJob = (resp.jobs || []).find((j) => (j.status === 'queued' || j.status === 'running')) || null;
    renderMain();
    if (state.activeJob) schedulePoll(state.activeJob.id); else clearTimer();
  }

  function schedulePoll(jobId) {
    clearTimer(); if (state.destroyed) return;
    state.timer = setTimeout(() => { state.timer = null; pollJob(jobId); }, 900);
  }
  async function pollJob(jobId) {
    if (state.destroyed || (ctx.isCurrent && !ctx.isCurrent())) return;
    let job;
    try { const r = await api.get('/api/audio-workbench/jobs/' + encodeURIComponent(jobId)); job = r.job; }
    catch (err) { if (state.destroyed) return; if (state.activeJob && state.activeJob.id === jobId) schedulePoll(jobId); return; }
    if (state.destroyed || !state.activeJob || state.activeJob.id !== jobId) return;
    state.activeJob = job; updateJobBox();
    if (job.status === 'queued' || job.status === 'running') { schedulePoll(jobId); return; }
    const ok = job.status === 'done';
    await loadDetail(state.selectedId);
    const doneText = job.kind === 'search' ? '搜声完成' : job.kind === 'separation' ? '分轨完成' : '分析完成';
    const failText = job.kind === 'search' ? '搜声未完成：' : job.kind === 'separation' ? '分轨未完成：' : '分析未完成：';
    if (ok) toast(doneText); else toast(failText + (job.error || job.errorCode || '任务失败'), true);
  }

  async function startAnalysisForCurrent() {
    const d = state.detail; if (!d) return;
    const recId = d.recording.id;
    try {
      const res = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(recId) + '/analyze', { withEvents: true, withFrames: true });
      if (res.reused) toast('已有分析任务在运行，继续等待'); else toast('已开始分析');
      await loadDetail(recId);
    } catch (err) { toast(err?.message || '无法开始分析', true); }
  }

  async function startYamnetSearch() {
    const d = state.detail; if (!d) return;
    const s = Number(root.querySelector('#awYStart')?.value); const e = Number(root.querySelector('#awYEnd')?.value);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s || s < 0 || e > (Number(d.recording.durationSec) || 0) + 0.01) { toast('示例起止时间需在录音范围内，且终点大于起点', true); return; }
    try { const res = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/search', { method: 'yamnet', startSec: s, endSec: e, topK: 8 }); toast(res.reused ? '已有搜声任务在运行' : '已开始 YAMNet 搜声'); await loadDetail(d.recording.id); }
    catch (err) { toast(err?.message || '无法开始 YAMNet 搜声', true); }
  }
  async function startClapSearch() {
    const d = state.detail; if (!d) return;
    const q = String(root.querySelector('#awClapQuery')?.value || '').trim();
    if (!q) { toast('请输入要搜索的声音描述', true); return; }
    try { const res = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/search', { method: 'clap', query: q, topK: 8 }); toast(res.reused ? '已有搜声任务在运行' : '已开始 CLAP 搜声'); await loadDetail(d.recording.id); }
    catch (err) { toast(err?.message || '无法开始 CLAP 搜声', true); }
  }
  async function startSeparation() {
    const d = state.detail; if (!d) return;
    const ok = await confirmDialog({ title: '开始人声/伴奏分离？', message: 'HTDemucs 在 CPU 上运行，可能耗时数分钟并占用内存。分离结果是模型估计，可能有串音；可随时切页，任务在服务端继续。', confirmText: '开始分离' });
    if (!ok) return;
    try { const res = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/separate', {}); toast(res.reused ? '已有分离任务在运行' : '已开始人声/伴奏分离'); await loadDetail(d.recording.id); }
    catch (err) { toast(err?.message || '无法开始分离', true); }
  }

  async function saveTranscript() {
    const d = state.detail; if (!d) return;
    const edits = Array.from(root.querySelectorAll('.aw-edit')); const base = d.transcript.revised || d.transcript.original || [];
    const segments = edits.map((el, i) => ({ id: base[i]?.id || ('seg-' + String(i + 1).padStart(4, '0')), startSec: base[i]?.startSec, endSec: base[i]?.endSec, text: el.value }));
    const btn = root.querySelector('#awSave'); if (btn) btn.disabled = true;
    try {
      const r = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/transcript', { baseRevision: d.transcript.revision || 0, segments });
      toast('修订已保存 · revision ' + r.transcript.revision);
      state.resume = { time: Number(root.querySelector('#awMedia')?.currentTime) || 0, play: false };
      await loadDetail(d.recording.id);
      await reloadList();
    } catch (err) { toast(err?.message || '保存失败', true); if (btn) btn.disabled = false; }
  }
  async function resetTranscript() {
    const d = state.detail; if (!d) return;
    const ok = await confirmDialog({ title: '恢复原始转写？', message: '原始转写会重新成为当前修订稿；原稿永远不会被删除。此操作会增加 revision。', confirmText: '恢复原稿' });
    if (!ok) return;
    try { const r = await api.post('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id) + '/transcript/reset', { baseRevision: d.transcript.revision || 0 }); toast('已恢复原稿 · revision ' + r.transcript.revision); state.resume = { time: Number(root.querySelector('#awMedia')?.currentTime) || 0, play: false }; await loadDetail(d.recording.id); await reloadList(); }
    catch (err) { toast(err?.message || '恢复原稿失败', true); }
  }
  async function deleteCurrent() {
    const d = state.detail; if (!d) return; if (state.activeJob) return;
    const ok = await confirmDialog({ title: '删除这段录音？', message: '会删除本角色库里的原文件、转写修订与派生证据；这个操作不可恢复。', confirmText: '确认删除', danger: true });
    if (!ok) return;
    try {
      const res = await fetch('/api/audio-workbench/recordings/' + encodeURIComponent(d.recording.id), { method: 'DELETE', credentials: 'same-origin' });
      const data = await res.json().catch(() => ({})); if (!res.ok || data.ok === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
      toast('已删除'); state.detail = null; state.selectedId = null; state.activeJob = null; clearTimer(); renderMain(); await reloadList();
    } catch (err) { toast(err?.message || '删除失败', true); }
  }

  async function uploadFile(file) {
    if (!file || state.uploading) return; state.uploading = true;
    const pick = root.querySelector('#awPick'); if (pick) pick.disabled = true;
    setLog('正在上传：' + file.name + '（' + fmtBytes(file.size) + '）…');
    try {
      const res = await fetch('/api/audio-workbench/import?name=' + encodeURIComponent(file.name), { method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({})); if (res.status === 401) { window.location.reload(); return; }
      if (!res.ok || data.ok === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
      setLog('已导入并开始分析：' + (data.recording.title || data.recording.originalName || '录音'));
      toast('已导入');
      await reloadList(); await loadDetail(data.recording.id); await startAnalysisForCurrent();
    } catch (err) { setLog('上传失败：' + (err?.message || String(err)), true); toast(err?.message || '上传失败', true); }
    finally { state.uploading = false; const p = root.querySelector('#awPick'); if (p) p.disabled = false; const f = root.querySelector('#awFile'); if (f) f.value = ''; }
  }

  root.addEventListener('click', (e) => {
    const rec = e.target.closest('[data-aw-rec]'); if (rec) { if (rec.dataset.awRec !== state.selectedId) loadDetail(rec.dataset.awRec); return; }
    const sk = e.target.closest('[data-aw-seek]'); if (sk) { e.preventDefault(); seek(Number(sk.dataset.awSeek)); }
  });
  root.querySelector('#awPick')?.addEventListener('click', () => root.querySelector('#awFile')?.click());
  root.querySelector('#awFile')?.addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) uploadFile(f); });
  root.querySelector('#awRefresh')?.addEventListener('click', reloadList);
  const onResize = () => { if (!state.destroyed) drawTimeline(); };
  window.addEventListener('resize', onResize);

  renderList(); renderMain();
  if (state.list.length) await loadDetail(state.list[0].id);
  return function cleanup() {
    if (state.destroyed) return; state.destroyed = true; clearTimer();
    window.removeEventListener('resize', onResize);
    const media = root.querySelector('#awMedia'); if (media) { try { media.pause(); } catch {} }
  };
}
