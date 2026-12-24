import path from 'node:path';
import { normalizeSourceRefs } from '../../core/life/work-cards.js';
import { recordNotesMetric } from '../../core/notes/organize.js';
import { NotesStore, formatNoteLine } from '../../core/notes/store.js';
import { NotesOrganizer, organizeSettingsFromConfig, resolveNotesRole } from '../../core/notes/organize.js';

export function notesRoot(paths) {
  return path.join(paths.dataDir, 'cetus-notes');
}

const META_KEYS = ['author', 'kind', 'person', 'personKey', 'scope', 'claim', 'validFrom', 'validUntil', 'lastUsedAt', 'useCount', 'explicitCorrection', 'pinned', 'protected', 'supersedes', 'correctedBy', 'mergedFrom', 'authors', 'archiveId'];
const ORIGIN_NAMES = ['self', 'user', 'external', 'unknown'];
const READ_ONLY_ORGANIZER_ACTIONS = ['plan', 'review', 'archive', 'recall'];
function withOrigin(note) {
  if (!note || typeof note !== 'object') return note;
  return { ...note, origin: ORIGIN_NAMES.includes(note.origin) ? note.origin : 'unknown' };
}
function metadataFrom(args, withDefaultOrigin = false) {
  const meta = {};
  if (withDefaultOrigin) meta.origin = args.origin || 'self';
  else if (args.origin !== undefined) meta.origin = args.origin;
  for (const key of META_KEYS) if (args[key] !== undefined) meta[key] = args[key];
  return meta;
}

const reserved = ['explicitCorrection','correctedBy','supersedes','mergedFrom','archiveId','authors','lastUsedAt','useCount'];
const denySource = () => ({ok:false,code:'NOTES_SOURCE_RESERVED',message:'来源、纠正关系及受保护记录由宿主管理。'});
const hasWebRef = refs => normalizeSourceRefs(refs).some(ref=>/^(https?|ftp):/.test(ref));

// Host-only entry. Never expose this callback through a model tool or infer consent from ctx.
export function saveOwnerCorrection({paths,getConfig}, fields) {
  const {title,text,personKey,person,scope,claim,validFrom,validUntil}=fields;
  if (![title,text,personKey,scope,claim].every(x=>typeof x==='string'&&x.trim()))return denySource();
  const store=new NotesStore({root:notesRoot(paths)});
  const r=store.save({title,text,personKey,person,scope,claim,validFrom,validUntil,
    origin:'user',author:'主人',explicitCorrection:true,protected:true});
  if(!r.ok||r.deduped)return r.deduped?{ok:false,code:'NOTES_DUPLICATE_REVIEW'}:r;
  const cfg=getConfig?.()||{};
  new NotesOrganizer({store,role:resolveNotesRole(cfg),options:organizeSettingsFromConfig(cfg)}).reconcile();
  return r;
}

export function createNotesTool({ paths, getConfig } = {}) {
  const store = new NotesStore({ root: notesRoot(paths) });
  const cfg = () => (typeof getConfig === 'function' ? (getConfig() || {}) : {});
  const organizer = () => {
    const config = cfg();
    return new NotesOrganizer({ store, role: resolveNotesRole(config), options: organizeSettingsFromConfig(config), now: () => Date.now() });
  };
  return async function executeNotes(args = {}) {
    const act = String(args.action || 'list').trim().toLowerCase();
    if(['save','update','delete'].includes(act)){
      const role=String(cfg().characterId||'').trim().toLowerCase().replace(/^(cetus|vela)-notes$/, '$1');
      if(reserved.some(k=>args[k]!==undefined)||
         (args.author!==undefined&&(!role||String(args.author).toLowerCase()!==role))||
         (args.origin!==undefined&&!['self','external','unknown'].includes(args.origin)))return denySource();
      const web=hasWebRef(args.sourceRefs??args.sources);
      if(act==='save'){
        args={...args,origin:web?'external':args.origin??'self'};
      }else{
        const entry=store._find(store._readIndex(),args.id);
        if(!entry||!['self','external'].includes(entry.origin)||entry.pinned||entry.protected||
           entry.explicitCorrection||entry.correctedBy?.length||entry.supersedes?.length||
           entry.archiveId||entry.mergedFrom?.length||
           (args.origin!==undefined&&entry.origin!==args.origin))return denySource();
        if(web&&entry.origin==='self')args={...args,origin:'external'};
      }
    }
    if (act === 'list') {
      const r = store.list({ query: args.query, limit: args.limit });
      return { ok: true, ...r, notes: r.notes.map((n) => { const withSrc = withOrigin(n); return { ...withSrc, line: formatNoteLine(withSrc) }; }) };
    }
    if (act === 'stats') return { ...store.stats(), organize: organizer().stats() };
    if (act === 'read') {
      const r = store.read({ id: args.id, offset: args.offset, maxChars: args.maxChars });
      return r && r.note ? { ...r, note: withOrigin(r.note) } : r;
    }
    if (act === 'search') {
      const r = store.search({ query: args.query, limit: args.limit });
      if(r.ok&&String(args.query||'').trim())recordNotesMetric(store.root,'search',r.notes.length,
        r.notes.reduce((n,e)=>n+String(e.snippet||'').length,0));
      return { ...r, notes: (r.notes || []).map((n) => { const withSrc = withOrigin(n); return { ...withSrc, line: formatNoteLine(withSrc) }; }) };
    }
    if (act === 'save') {
      const r = store.save({ title: args.title, text: args.text, sourceRefs: args.sourceRefs ?? args.sources, ...metadataFrom(args, true) });
      if (r.ok) organizer().reconcile();
      return r.ok ? { ...r, note: withOrigin(r.note), line: formatNoteLine(r.note) } : r;
    }
    if (act === 'update') {
      const r = store.update({ id: args.id, title: args.title, text: args.text, sourceRefs: args.sourceRefs ?? args.sources, ...metadataFrom(args, false) });
      if (r.ok) organizer().reconcile();
      return r.ok ? { ...r, note: withOrigin(r.note), line: formatNoteLine(r.note) } : r;
    }
    if (act === 'delete') return store.delete({ id: args.id });
    // Model-driven confirm=true is never owner consent: organizer writes/undo exist only behind the authenticated console.
    if (act === 'apply' || act === 'restore') return { ok: false, code: 'NOTES_OWNER_ONLY', message: '整理写入与撤销只能由已登录的主人在控制台预览并确认；模型工具不提供 apply/restore 写入动作。' };
    if (READ_ONLY_ORGANIZER_ACTIONS.includes(act)) {
      const org = organizer();
      if (!org.options.enabled) return { ok: false, code: 'NOTES_ORGANIZE_DISABLED', message: '笔记自动整理功能开关未开启。' };
      if (act === 'plan') return org.plan({ force: args.force === true });
      if (act === 'review') return org.review(args.planId);
      if (act === 'archive') return org.archive({ archiveId: args.archiveId ?? args.id });
      const r=org.summarySearch({ query: args.query, limit: args.limit, maxChars: args.maxChars });
      if(r.ok&&String(args.query||'').trim())recordNotesMetric(store.root,'recall',r.notes.length,r.text.length);
      return r;
    }
    throw new Error('未知 notes 动作：' + act + '（可用 list/read/search/save/update/delete/stats/plan/review/archive/recall；整理 apply/restore 仅限主人控制台）');
  };
}
