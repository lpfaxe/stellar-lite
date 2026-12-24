// Opt-in only. Fixed local installation: no executable, flags or arbitrary model
// paths are accepted from a video request. Both role processes use one stateDir.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ensurePrivateTree } from '../video/private-root.js';
import { requestModel } from './model-pipe.js';

// Deployment-controlled root only: no request-supplied executable or model path.
export function resolveManagedModelRoot() {
  const root=String(process.env.STELLAR_MEDIA_MODEL_ROOT||'').trim();
  return root && path.isAbsolute(root) && (process.platform!=='win32' || /^[a-z]:[\\/]/i.test(root)) ? path.normalize(root) : '';
}
const adapter=fileURLToPath(new URL('../../scripts/media-model-service.py',import.meta.url));
const models={
  asr:{ provider:'sensevoice', tag:'sensevoice-small-int8@2365bae', files:[
    ['--model','sensevoice-small-int8/model.int8.onnx','c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51'],
    ['--tokens','sensevoice-small-int8/tokens.txt','f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'],
  ]},
  ocr:{ provider:'ppocr-v5', tag:'ppocr-v5-mobile@v3.10.0', files:[
    ['--det-model','ppocr-v5-mobile/ch_PP-OCRv5_det_mobile.onnx','4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae'],
    ['--rec-model','ppocr-v5-mobile/ch_PP-OCRv5_rec_mobile.onnx','5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5'],
    ['--rec-keys','ppocr-v5-mobile/ppocrv5_dict.txt','d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b'],
  ]},
};
const digest=value=>createHash('sha256').update(value).digest('hex');
const checked=new Map();
const cooldown=new Map();
const fault=code=>Object.assign(new Error(code),{code});
const bound=(n,min,max,fallback)=>Number.isFinite(n)?Math.max(min,Math.min(Math.floor(n),max)):fallback;

async function asset(file,expected) {
  const stat=await fs.promises.stat(file);
  const stamp=[stat.ino,stat.size,stat.ctimeMs,stat.mtimeMs].join(':');
  if (checked.get(file)===stamp) return;
  const hash=createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex')!==expected) throw fault('media.model_mismatch');
  checked.set(file,stamp);
}

async function readSecret(dir) {
  const root=await ensurePrivateTree(dir);
  const file=path.join(root,'media-pipe-v1.key');
  try { await fs.promises.writeFile(file,randomBytes(32),{flag:'wx',mode:0o600}); }
  catch(e) { if (e.code!=='EEXIST') throw e; }
  const st=await fs.promises.lstat(file);
  if (!st.isFile() || st.size!==32 || st.nlink!==1) throw fault('media.private_state_required');
  const key=await fs.promises.readFile(file);
  if (key.length!==32) throw fault('media.private_state_required');
  return key;
}

function configured(cfg,kind) {
  if (kind==='asr') return cfg.audio?.chunked?.serviceUrl || cfg.audio?.localCmd || cfg.audio?.chunked?.localCmd;
  return cfg.media?.ocr?.localServiceUrl || cfg.ocr?.localServiceUrl || cfg.media?.ocr?.localCmd || cfg.ocr?.localCmd;
}

export function managedRecognition(cfg,ctx) {
  const options=cfg.videoWatch?.managedModels;
  if (options?.enabled!==true) return null;
  let credentials;
  return async (kind,needed) => {
    if (configured(cfg,kind) || options[kind]===false) return null;
    if (!needed) return {code:kind==='asr'?'media.no_audio':'media.no_frames'};
    if (process.platform!=='win32' || typeof options.stateDir!=='string' ||
        !/^[a-z]:[\\/]/i.test(options.stateDir)) return {code:'media.private_state_required'};
    const lab=resolveManagedModelRoot();
    if (!lab) return {code:'media.model_missing'};
    const executable=path.join(lab,'.venv','Scripts','python.exe');
    let secret;
    try {
      credentials??=readSecret(options.stateDir);
      secret=await credentials;
    } catch { return {code:'media.private_state_required'}; }
    const model=models[kind];
    const threads=bound(ctx.threads,1,3,2);
    const args=['-I','-B','-u',adapter,'--stdio','--provider',model.provider,'--threads',String(threads),'--model-tag',model.tag];
    let fingerprint;
    try {
      const python=await fs.promises.stat(executable);
      const runtime=await fs.promises.stat(path.join(lab,'.venv','Lib','site-packages'));
      for(const [flag,relative,expected] of model.files) {
        if(ctx.signal?.aborted) return {code:'media.cancelled'};
        const file=path.join(lab,'models',relative);
        await asset(file,expected);
        args.push(flag,file);
      }
      fingerprint=digest(JSON.stringify([model,threads,lab,python.mtimeMs,runtime.mtimeMs,
        digest(await fs.promises.readFile(adapter))]));
    } catch(e) { return {code:e.code==='media.model_mismatch'?e.code:'media.model_missing'}; }
    const idleMs=bound(options.idleSeconds,5,1800,120)*1000;
    const timeoutMs=bound(options.timeoutSeconds,5,120,45)*1000;
    const pipeId=digest(Buffer.concat([secret,Buffer.from([fingerprint,idleMs,timeoutMs].join(':'))]));
    const stop=new AbortController();
    const signal=ctx.signal?AbortSignal.any([ctx.signal,stop.signal]):stop.signal;
    const session={fingerprint,signal,code:''};
    session.run=async (source,language)=>{
      if (session.code) throw fault(session.code);
      // Consult the breaker only on cache misses, never penalize cached reads.
      if (cooldown.get(pipeId)>Date.now()) {
        session.code='media.worker_cooling';
        stop.abort();
        throw fault(session.code);
      }
      try {
        const file=kind==='asr'?source:source.imagePath;
        if ((await fs.promises.stat(file)).size>16*1024*1024) throw fault('media.oversize');
        const data=(await fs.promises.readFile(file,{signal})).toString('base64');
        const payload=kind==='asr'?{format:'wav',language,audioBase64:data}:{imageBase64:data};
        const result=await requestModel({secret,pipeId,executable,args,idleMs,timeoutMs,signal},payload);
        if(result.model!==model.tag) throw fault('media.identity');
        cooldown.delete(pipeId);
        return result;
      } catch(e) {
        session.code=String(e.code||'').startsWith('media.')?e.code:'media.worker_failed';
        if (['media.model_timeout','media.worker_unavailable'].includes(session.code)) {
          cooldown.set(pipeId,Date.now()+30000);
        }
        stop.abort();
        throw fault(session.code);
      }
    };
    return session;
  };
}
