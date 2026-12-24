import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function json(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

const RECORD_COLUMNS = {
  title: 'title', originalName: 'original_name', ext: 'ext', mime: 'mime', relPath: 'rel_path',
  sizeBytes: 'size_bytes', sha256: 'sha256', durationSec: 'duration_sec', hasAudio: 'has_audio', hasVideo: 'has_video',
  width: 'width', height: 'height', sampleRate: 'sample_rate', channels: 'channels', status: 'status', error: 'error',
  analyzedAt: 'analyzed_at', updatedAt: 'updated_at', transcriptRevision: 'transcript_revision',
};
const RECORD_JSON = {
  evidence: ['evidence_json', null], transcriptOriginal: ['transcript_original_json', []], transcriptRevised: ['transcript_revised_json', null],
};
const JOB_COLUMNS = {
  status: 'status', stage: 'stage', progress: 'progress', startedAt: 'started_at', finishedAt: 'finished_at',
  errorCode: 'error_code', error: 'error',
};
const JOB_JSON = { params: ['params_json', {}], result: ['result_json', {}] };

export class AudioWorkbenchStore {
  constructor({ filePath, now = () => Date.now() } = {}) {
    if (!filePath) throw new Error('audio workbench store missing filePath');
    this.filePath = filePath;
    this.now = typeof now === 'function' ? now : () => Date.now();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    try { this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;'); } catch {}
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS audio_workbench_recordings (' +
      'id TEXT PRIMARY KEY, title TEXT NOT NULL, original_name TEXT NOT NULL, ext TEXT NOT NULL, mime TEXT NOT NULL, ' +
      'rel_path TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT \'\', duration_sec REAL NOT NULL DEFAULT 0, ' +
      'has_audio INTEGER NOT NULL DEFAULT 0, has_video INTEGER NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0, ' +
      'sample_rate INTEGER NOT NULL DEFAULT 0, channels INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT \'imported\', error TEXT NOT NULL DEFAULT \'\', ' +
      'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, analyzed_at INTEGER, evidence_json TEXT NOT NULL DEFAULT \'{}\', ' +
      'transcript_original_json TEXT NOT NULL DEFAULT \'[]\', transcript_revised_json TEXT, transcript_revision INTEGER NOT NULL DEFAULT 0); ' +
      'CREATE INDEX IF NOT EXISTS idx_aw_recordings_created ON audio_workbench_recordings(created_at DESC); ' +
      'CREATE TABLE IF NOT EXISTS audio_workbench_jobs (' +
      'id TEXT PRIMARY KEY, recording_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT \'\', progress REAL NOT NULL DEFAULT 0, ' +
      'created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, error_code TEXT NOT NULL DEFAULT \'\', error TEXT NOT NULL DEFAULT \'\', ' +
      'params_json TEXT NOT NULL DEFAULT \'{}\', result_json TEXT NOT NULL DEFAULT \'{}\'); ' +
      'CREATE INDEX IF NOT EXISTS idx_aw_jobs_recording ON audio_workbench_jobs(recording_id, created_at DESC); ' +
      'CREATE INDEX IF NOT EXISTS idx_aw_jobs_status ON audio_workbench_jobs(status);'
    );
  }

  close() { try { this.db.close(); } catch {} }

  _record(row) {
    if (!row) return null;
    const rec = {
      id: row.id, title: row.title, originalName: row.original_name, ext: row.ext, mime: row.mime, relPath: row.rel_path,
      sizeBytes: Number(row.size_bytes) || 0, sha256: row.sha256 || '', durationSec: Number(row.duration_sec) || 0,
      hasAudio: Boolean(row.has_audio), hasVideo: Boolean(row.has_video), width: Number(row.width) || 0, height: Number(row.height) || 0,
      sampleRate: Number(row.sample_rate) || 0, channels: Number(row.channels) || 0, status: row.status || 'imported', error: row.error || '',
      createdAt: Number(row.created_at) || 0, updatedAt: Number(row.updated_at) || 0, analyzedAt: row.analyzed_at == null ? null : Number(row.analyzed_at),
      transcriptRevision: Number(row.transcript_revision) || 0,
    };
    if (row.evidence_json !== undefined) rec.evidence = json(row.evidence_json, null);
    if (row.transcript_original_json !== undefined) rec.transcriptOriginal = json(row.transcript_original_json, []);
    if (row.transcript_revised_json !== undefined) rec.transcriptRevised = row.transcript_revised_json == null ? null : json(row.transcript_revised_json, []);
    return rec;
  }

  _job(row) {
    if (!row) return null;
    return {
      id: row.id, recordingId: row.recording_id, kind: row.kind, status: row.status, stage: row.stage || '',
      progress: Number(row.progress) || 0, createdAt: Number(row.created_at) || 0,
      startedAt: row.started_at == null ? null : Number(row.started_at), finishedAt: row.finished_at == null ? null : Number(row.finished_at),
      errorCode: row.error_code || '', error: row.error || '', params: json(row.params_json, {}), result: json(row.result_json, {}),
    };
  }

  createRecording(rec) {
    const now = this.now();
    const r = { createdAt: now, updatedAt: now, ...rec };
    this.db.prepare(
      'INSERT INTO audio_workbench_recordings (id,title,original_name,ext,mime,rel_path,size_bytes,sha256,duration_sec,has_audio,has_video,width,height,sample_rate,channels,status,error,created_at,updated_at,analyzed_at,evidence_json,transcript_original_json,transcript_revised_json,transcript_revision) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      String(r.id), String(r.title || r.originalName || r.id), String(r.originalName || ''), String(r.ext || ''), String(r.mime || 'application/octet-stream'),
      String(r.relPath || ''), Number(r.sizeBytes) || 0, String(r.sha256 || ''), Number(r.durationSec) || 0, r.hasAudio ? 1 : 0, r.hasVideo ? 1 : 0,
      Number(r.width) || 0, Number(r.height) || 0, Number(r.sampleRate) || 0, Number(r.channels) || 0, String(r.status || 'imported'), String(r.error || ''),
      Number(r.createdAt) || now, Number(r.updatedAt) || now, r.analyzedAt == null ? null : Number(r.analyzedAt),
      JSON.stringify(r.evidence ?? null), JSON.stringify(r.transcriptOriginal ?? []), r.transcriptRevised == null ? null : JSON.stringify(r.transcriptRevised),
      Number(r.transcriptRevision) || 0
    );
    return this.getRecording(r.id);
  }

  getRecording(id) { return this._record(this.db.prepare('SELECT * FROM audio_workbench_recordings WHERE id = ?').get(String(id || ''))); }

  listRecordings() {
    const rows = this.db.prepare('SELECT id,title,original_name,ext,mime,size_bytes,duration_sec,has_audio,has_video,width,height,sample_rate,channels,status,error,created_at,updated_at,analyzed_at,transcript_revision FROM audio_workbench_recordings ORDER BY created_at DESC, id DESC').all();
    return rows.map((r) => this._record(r));
  }

  updateRecording(id, patch = {}) {
    const sets = [];
    const args = [];
    for (const [k, v] of Object.entries(patch)) {
      if (RECORD_COLUMNS[k]) { sets.push(RECORD_COLUMNS[k] + ' = ?'); args.push(typeof v === 'boolean' ? (v ? 1 : 0) : (v == null ? null : v)); }
      else if (RECORD_JSON[k]) { sets.push(RECORD_JSON[k][0] + ' = ?'); args.push(v == null && k !== 'transcriptOriginal' ? null : JSON.stringify(v ?? RECORD_JSON[k][1])); }
    }
    if (!sets.length) return this.getRecording(id);
    if (!Object.prototype.hasOwnProperty.call(patch, 'updatedAt')) { sets.push('updated_at = ?'); args.push(this.now()); }
    args.push(String(id));
    this.db.prepare('UPDATE audio_workbench_recordings SET ' + sets.join(', ') + ' WHERE id = ?').run(...args);
    return this.getRecording(id);
  }

  deleteRecording(id) {
    const r = this.db.prepare('DELETE FROM audio_workbench_recordings WHERE id = ?').run(String(id || ''));
    this.db.prepare('DELETE FROM audio_workbench_jobs WHERE recording_id = ?').run(String(id || ''));
    return Number(r.changes) > 0;
  }

  countRecordings() { return Number(this.db.prepare('SELECT COUNT(*) AS n FROM audio_workbench_recordings').get().n) || 0; }

  createJob(job) {
    const now = this.now();
    this.db.prepare(
      'INSERT INTO audio_workbench_jobs (id,recording_id,kind,status,stage,progress,created_at,started_at,finished_at,error_code,error,params_json,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(String(job.id), String(job.recordingId), String(job.kind), String(job.status || 'queued'), String(job.stage || ''), Number(job.progress) || 0,
      Number(job.createdAt) || now, job.startedAt == null ? null : Number(job.startedAt), job.finishedAt == null ? null : Number(job.finishedAt),
      String(job.errorCode || ''), String(job.error || ''), JSON.stringify(job.params ?? {}), JSON.stringify(job.result ?? {}));
    return this.getJob(job.id);
  }

  getJob(id) { return this._job(this.db.prepare('SELECT * FROM audio_workbench_jobs WHERE id = ?').get(String(id || ''))); }

  updateJob(id, patch = {}) {
    const sets = []; const args = [];
    for (const [k, v] of Object.entries(patch)) {
      if (JOB_COLUMNS[k]) { sets.push(JOB_COLUMNS[k] + ' = ?'); args.push(v == null && !['error', 'errorCode', 'stage'].includes(k) ? null : v); }
      else if (JOB_JSON[k]) { sets.push(JOB_JSON[k][0] + ' = ?'); args.push(JSON.stringify(v ?? JOB_JSON[k][1])); }
    }
    if (!sets.length) return this.getJob(id);
    args.push(String(id));
    this.db.prepare('UPDATE audio_workbench_jobs SET ' + sets.join(', ') + ' WHERE id = ?').run(...args);
    return this.getJob(id);
  }

  listJobsForRecording(recordingId, limit = 20) {
    return this.db.prepare('SELECT * FROM audio_workbench_jobs WHERE recording_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(recordingId), Math.max(1, Math.min(100, Number(limit) || 20))).map((r) => this._job(r));
  }

  findActiveJob(recordingId, kind = null) {
    const rows = kind
      ? this.db.prepare("SELECT * FROM audio_workbench_jobs WHERE recording_id = ? AND kind = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1").all(String(recordingId), String(kind))
      : this.db.prepare("SELECT * FROM audio_workbench_jobs WHERE recording_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1").all(String(recordingId));
    return rows.length ? this._job(rows[0]) : null;
  }

  listActiveJobs() {
    return this.db.prepare("SELECT * FROM audio_workbench_jobs WHERE status IN ('queued','running') ORDER BY created_at ASC").all().map((r) => this._job(r));
  }

  recoverInterrupted() {
    const msg = '服务重启，任务已中断，可重新发起分析';
    const changed = this.db.prepare("UPDATE audio_workbench_jobs SET status = 'failed', error_code = 'interrupted', error = ?, finished_at = ? WHERE status IN ('queued','running')").run(msg, this.now());
    const stuck = this.db.prepare("SELECT id, evidence_json FROM audio_workbench_recordings WHERE status = 'analyzing'").all();
    for (const r of stuck) {
      const hasEvidence = Boolean(r.evidence_json && r.evidence_json !== '{}' && r.evidence_json !== 'null');
      this.updateRecording(r.id, { status: hasEvidence ? 'partial' : 'imported', error: msg });
    }
    return Number(changed.changes) || 0;
  }
}
