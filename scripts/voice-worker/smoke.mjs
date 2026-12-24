import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { synthesizeEdge, synthesizeRvc } from './index.mjs';
const args=process.argv.slice(2); const rvcIdx=args.indexOf('--rvc-config');
const cfgFile=rvcIdx>=0?args[rvcIdx+1]:'';
const outDir=fs.mkdtempSync(path.join(os.tmpdir(),'voice-worker-smoke-'));
let res;
if(cfgFile){ const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8')); res=await synthesizeRvc('你好，这是一条语音合成测试。',{outDir, rvc:cfg.rvc||cfg}); } else { res=await synthesizeEdge('你好，这是一条语音合成测试。',{outDir}); }
const buf=fs.readFileSync(res.file); const ok=res.bytes>1000 && buf.length===res.bytes && (res.provider==='rvc' ? buf.subarray(0,4).toString()==='RIFF' : (buf[0]===0x49 && buf[1]===0x44 && buf[2]===0x33 || buf[0]===0xFF));
console.log(JSON.stringify({...res,headerOk:ok}));
if(!ok) process.exit(1);
