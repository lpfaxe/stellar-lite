import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { OneBotClient } from '../tools/qq/onebot.js';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'sl-onebot-stream-'));
const sample=Buffer.alloc(200007);for(let i=0;i<sample.length;i++)sample[i]=i%251;
const file=path.join(root,'sample.bin');fs.writeFileSync(file,sample);
const hash=crypto.createHash('sha256').update(sample).digest('hex');
let response={status:'ok',retcode:0,data:{file_id:'mock-file'}};
let calls=0;
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const c of req)chunks.push(c);
 const all=Buffer.concat(chunks);calls++;
 assert.equal(req.url,'/upload_private_file');
 assert.equal(req.headers['authorization'],'Bearer synthetic-token');
 assert.equal(+req.headers['content-length'],all.length);
 const obj=JSON.parse(all.toString('utf8'));
 assert.equal(obj.user_id,10001);assert.equal(obj.name,'测试.bin');assert.equal(obj.upload_file,true);
 assert.deepEqual(Buffer.from(obj.file.slice(9),'base64'),sample);
 res.setHeader('content-type','application/json');res.end(JSON.stringify(response));
});
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const bot=new OneBotClient(()=>({}));bot.resolveEndpoint=async()=>({httpUrl:'http://127.0.0.1:'+server.address().port,token:'synthetic-token'});
 const call=()=>bot.uploadPrivateFileStream('10001',{filePath:file,name:'测试.bin',expectedBytes:sample.length,expectedSha256:hash,timeoutMs:5000});
 assert.equal((await call()).file_id,'mock-file');
 response={status:'failed',retcode:0,data:{file_id:'must-not-confirm'}};
 await assert.rejects(call,'failed OneBot status must reject even if retcode is 0');
 response={retcode:100,data:{file_id:'must-not-confirm'}};
 await assert.rejects(call,'nonzero retcode must reject without status');
 assert.equal(calls,3);
 console.log('OneBot streaming local mock protocol and error handling: PASS');
}finally{
 server.closeAllConnections?.();await new Promise(r=>server.close(r));
 if(path.basename(root).startsWith('sl-onebot-stream-')&&path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep))fs.rmSync(root,{recursive:true,force:true});
}
