import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
const root=new URL('../',import.meta.url).href;
const {createStatementLedgerProcessor}=await import(root+'core/work/finance/statement-processor.js');
const {buildSyntheticTextPdf}=await import(root+'scripts/test-phase2b2b-b2-pdf.mjs');
const {buildSyntheticZip}=await import(root+'scripts/test-phase2b2b-b3-zip.mjs');
const {buildSyntheticBankDualColCsv}=await import(root+'scripts/test-phase2b2b-b1-bank.mjs');
const {WorkLedger}=await import(root+'core/work/ledger.js');
const {DelegationService}=await import(root+'core/work/delegation.js');
const p=createStatementLedgerProcessor();
const line=(y,arr)=>arr.map((text,i)=>({x:[30,130,200,280,350,420,480,540][i],y,text}));
const page=(id,amt,status='交易成功',currency='CNY',dir='借')=>[
{x:30,y:780,text:'银行账号：[6222021001009988776]'},
...line(750,['交易时间','记账日期','交易摘要','币种','交易金额','借贷标志','交易状态','核心流水号']),
...line(730,['2026-12-02 12:30:00','2026-12-02','POS消费',currency,amt,dir,status,id])];
async function run(rawBytes){
const material={materialId:'testA',contentSha256:createHash('sha256').update(rawBytes).digest('hex')};
const output=await p.parseMaterial({material,rawBytes});
const result=await p.computeResult({parsedMaterials:[{...material,output}]});
const gross=result.currencySummaries.CNY?.consumptionGrossMinor;
console.log('gross',gross,output.rows.map(r=>r.rawTxId),result.pendingReviewItems.map(x=>x.kind));
return {gross,result,output};
}
for(const [desc,args,expected] of [['success',[],13000],['failed',['交易失败'],3000],['pending',['处理中'],3000],['currency',['交易成功','ZZZ'],3000],['credit sign',['交易成功','CNY','贷'],3000]]){
test('PDF '+desc,async()=>{
const {gross,result,output}=await run(buildSyntheticTextPdf({pages:[page('OK','-30.00'),page('CHECK','-100.00',...args)]}));
assert.equal(gross,expected);
if(expected===3000){assert.ok(!output.rows.some(x=>x.rawTxId==='CHECK'));assert.ok(result.pendingReviewItems.length||output.excludedRows.length);}
});
}
const row=(id,amt,bal,day,status='交易成功')=>['2026-12-0'+day+' 12:30:00','2026-12-0'+day,'POS消费','商家',amt,'',bal,'CNY',status,id,'','消费'];
const bank=(...rows)=>buildSyntheticBankDualColCsv({rows});
const a=row('A','100.00','900.00',1),b=row('B','30.00','870.00',2);
for(const [desc,rows] of [['ascending',[a,b]],['descending',[b,a]],['failed',[a,b,row('C','200','670',3,'交易失败')]]])test('bank '+desc,async()=>{
const {gross,result}=await run(bank(...rows));assert.equal(gross,13000);
assert.ok(!result.pendingReviewItems.some(i=>i.kind==='balance_continuity_break'));
});
for(const mode of ['valid','duplicate','two gaps'])test('ZIP '+mode,async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-batch-'));
 let at=new Date(2026,11,21,12).getTime();const now=()=>at;
 const ledger=new WorkLedger({filePath:path.join(dir,'test.db'),now});
 t.after(()=>{ledger.db.close();fs.rmSync(dir,{recursive:true,force:true})});
 const scope={userId:'100001',conversationKey:'private:100001'};
 const cfg={characterId:'vela',ownerQQ:scope.userId,work:{enabled:true,delegation:{enabled:true}},autonomy:{quietHours:['23:30','08:30']}};
 let files=0,compute=0,parse=0,gross;
 const svc=new DelegationService({workLedger:ledger,dataDir:dir,getConfig:()=>cfg,now,
 onebot:{async sendPrivateMsg(){return {message_id:1}},async uploadPrivateFile(){files++;return {file_id:'2'}}},
 processor:{...p,async parseMaterial(a){parse++;return p.parseMaterial(a)},async computeResult(a){compute++;const result=await p.computeResult(a);gross=result.currencySummaries.CNY.consumptionGrossMinor;return result}}});
 const stage=(id,name,bytes)=>svc.stageInboundAttachment({...scope,messageId:id,file:{fileId:id,name,bytes}});
 const entries=[{name:'ok.csv',data:bank(a)},{name:'part1/fix.csv',data:'broken'}];
 if(mode==='two gaps')entries.push({name:'part2/fix.csv',data:'broken2'});
 await stage('z','账单.zip',buildSyntheticZip(entries));
 const d=svc.createFromTrustedInbound({...scope,messageId:'c',text:'帮我核对压缩包里的账单，把重复的纠正一下，整理成表格给我。'}).delegation;
 assert.ok(d);at+=5000;await svc.tick();
 const status=()=>svc.summary().delegations[0].status;
 console.log('before',mode,status(),svc.summary().delegations[0].missing.map(x=>x.kind));
 assert.equal(status(),'needs_materials');assert.equal(files,0);
 at+=5000;await stage('r','fix.csv',mode==='duplicate'?bank(a):bank(b));
 at+=5000;await svc.tick();at+=5000;await svc.tick();
 console.log('after',mode,status(),{parse,compute,files,gross});
 if(mode==='valid'){assert.equal(files,1);assert.equal(gross,13000);assert.equal(parse,2);}
 else {assert.equal(files,0);assert.equal(compute,0);}
});
for(const tail of ['8899','7788']) test('bank mirror '+tail,async()=>{
const wx=Buffer.from(['微信支付账单明细','微信号：[test_wallet]','交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,银行流水号,备注','2026-12-01 12:30:00,商户消费,商家,用品,支出,100.00,借记卡('+tail+'),支付成功,WX100,M100,NUCC111000,/'].join('\n'));
const mirror=a.slice();mirror[10]='NUCC111000';
const {gross}=await run(buildSyntheticZip([{name:'a.csv',data:wx},{name:'b.csv',data:bank(mirror,b)}]));
assert.equal(gross,tail==='8899'?13000:23000);
});
test('PDF text and image-only page',async()=>{
 const src=buildSyntheticTextPdf({pages:[page('OK','-30.00'),[{x:30,y:730,text:'X'.repeat(400)}]]}).toString('latin1');
 const start=src.lastIndexOf('BT\n/F1'),end=src.indexOf('\nendstream',start);
 const pixels=Array.from({length:32},(_,i)=>i%3?'AA55AA55':'00FFFF00').join('');
 const stream='q 500 0 0 700 30 30 cm BI /W 32 /H 32 /BPC 1 /CS /G /F /AHx ID\n'+pixels+'>\nEI Q';
 assert.ok(start>0&&end-start>stream.length);
 const bytes=Buffer.from(src.slice(0,start)+stream.padEnd(end-start)+src.slice(end),'latin1');
 let output;
 try{output=await p.parseMaterial({material:{materialId:'two'},rawBytes:bytes})}catch(e){assert.match(e.code||'',/pdf|ocr|page/);return}
 console.log('mixed',output.pageCount,output.extractionMode,output.rows.length,output.errors.length,output.reviewHints.length);
 assert.ok([...output.errors,...output.reviewRows,...output.reviewHints].some(x=>x.pageNumber===2)||output.partialFailure);
});

test('actual balance gap forward and reverse',async()=>{
  const wrong=row('B','30.00','860.00',2);
  for(const rows of [[a,wrong],[wrong,a]]){
    const {result}=await run(bank(...rows));
    assert.ok(result.pendingReviewItems.some(x=>x.kind==='balance_continuity_break'));
  }
});
