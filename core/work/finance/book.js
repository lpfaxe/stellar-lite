import {createHash} from 'node:crypto';
const accountKey = id => createHash('sha256').update(String(id||'')).digest('hex').slice(0,8);
import { createStatementLedgerProcessor } from './statement-processor.js';
import { formatMinorUnits, safeAddMinor } from './money.js';

const types = {expense:'消费',income:'收入',refund:'退款',advance_out:'垫付',advance_reimburse:'垫付收回',repayment:'还款',balance_snapshot:'余额快照',internal_transfer_out:'内部转出',internal_transfer_in:'内部转入'};
const dir = {inflow:'流入',outflow:'流出'};
function money(n,c) {
  if (!Number.isSafeInteger(n)) return '';
  return String(Math.abs(n)).length>15 ? formatMinorUnits(n,c) : Number(formatMinorUnits(n,c).split(' ')[0]);
}
function day(r) {
  return new Date(Date.parse(r.occurredAt)+28800000).toISOString().slice(0,10);
}
function totals(rows,key) {
  const groups=new Map();
  for(const r of rows){
    if(r.excluded || r.eventType==='balance_snapshot') continue;
    const name=key(r)||'未分类', id=JSON.stringify([name,r.currency]);
    if(!groups.has(id)) groups.set(id,{name,c:r.currency,n:0,inc:0,out:0});
    const g=groups.get(id);g.n++;
    if(r.direction==='inflow') g.inc=safeAddMinor(g.inc,r.amountMinor);
    if(r.direction==='outflow') g.out=safeAddMinor(g.out,r.amountMinor);
  }
  return [...groups.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(g=>[g.name,g.c,g.n,money(g.inc,g.c),money(g.out,g.c),money(g.inc-g.out,g.c)]);
}

async function workbook(result,ctx,edits,materials) {
  const {default:ExcelJS}=await import('exceljs');
  const wb=new ExcelJS.Workbook();
  wb.creator='Stellar Lite';
  const rows=result.tableRows;
  const pending=result.pendingReviewItems;
  function sheet(name,headers,data){
    const page=wb.addWorksheet(name,{views:[{state:'frozen',ySplit:1}],properties:{tabColor:{argb:'FF16796E'}}});
    page.columns=headers.map(h=>({header:h,width:/说明|来源|摘要|原因|商户|修正|位置/.test(h)?34:/编号|标识/.test(h)?30:18}));
    page.autoFilter={from:'A1',to:{row:Math.max(1,data.length+1),column:headers.length}};
    for(const rec of data) {
      const row=page.addRow(rec.map(v=>typeof v==='number'?v:String(v??'').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g,'').slice(0,32000)));
      row.eachCell((cell,i)=>{
        if(typeof cell.value==='number' && !/笔数|行号|版本/.test(headers[i-1]))cell.numFmt='#,##0.00#;[Red](#,##0.00#);0.00';
        if(row.number%2===0)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFEAF5F4'}};
      });
    }
    const head=page.getRow(1);head.height=26;
    head.eachCell(cell=>{cell.font={bold:true,color:{argb:'FFFFFFFF'}};cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF104459'}};});
  }
  const visibleIds=new Set(rows.map(r=>r.eventId));
  const summaries=Object.entries(result.currencySummaries);
  sheet('财务总览',['账本','版本','币种','收入','总消费','已核实退款','净消费','未核实退款','净现金流','待收垫付','待核项数','说明'],
    summaries.map(([c,s])=>[ctx.code,ctx.version,c,...[s.incomeMinor,s.consumptionGrossMinor,s.refundsAppliedMinor,s.consumptionAfterVerifiedRefundsMinor,s.refundPendingMinor,s.cashflow.netCashflowMinor,s.advance.unrecoveredMinor].map(v=>money(v,c)),pending.length,'净消费仅扣已核实退款。分组表按现金流统计，日期为北京时间。']));
  const cols=['交易编号','日期','平台','商户','分类','类型','方向','币种','金额','状态','原因','关联编号','材料标识','来源工作表','行号','摘要'];
  const detail=r=>[r.eventId,day(r),r.sourceChannel,r.merchant,r.category,types[r.eventType]||r.eventType,dir[r.direction]||'',r.currency,money(r.amountMinor,r.currency),r.excluded?'排除':'保留',r.excludedReason,r.linkedDuplicateOf,r.materialCode,r.sheetName,r.rowIndex,r.note];
  sheet('交易明细',cols,rows.map(detail));
  const stats=['币种','笔数','流入','流出','净流量'];
  sheet('分类统计',['分类',...stats],totals(rows,r=>r.category));
  sheet('每日收支',['日期',...stats],totals(rows,day));
  sheet('账户统计',['平台及账号尾部',...stats],totals(rows,r=>r.sourceChannel+' · '+String(r.accountId||'').slice(-4)+' · '+accountKey(r.accountId)));
  sheet('重复与排除',cols,[...rows.filter(r=>r.excluded).map(detail),...(result.excludedItems||[]).filter(x=>!visibleIds.has(x.eventId)).map(x=>[x.eventId,'',x.source?.sourceChannel,x.merchant,'','','',x.currency,money(x.amountMinor,x.currency),'排除',x.reason,'',x.source?.materialCode,x.source?.sheetName,x.source?.rowIndex])]);
  sheet('退款明细',cols,rows.filter(r=>r.eventType==='refund').map(detail));
  sheet('待核对',['类型','原因','币种','金额','交易编号','材料标识','来源工作表','行号'],pending.map(x=>[x.kind,x.reason,x.currency,x.currency?money(x.amountMinor,x.currency):'',x.eventIds?.join(', '),x.materialCode,x.sheetName,x.rowIndex]));
  sheet('人工修正',['版本','修正编号','交易编号','操作','修正内容','时间 UTC'],edits.map(x=>[x.version,x.correctionId,x.targetEventId||x.targetCorrectionId,x.action,JSON.stringify(x.patch||{}),new Date(x.at).toISOString()]));
  sheet('来源与版本',['账本','版本','材料标识','平台','格式','摘要 SHA256','来源成员','解析状态','规则版本'],materials.flatMap(({materialId,contentSha256,output:o})=>
    (o.archiveManifest?.members||[{}]).map(m=>[ctx.code,ctx.version,o.materialCode||materialId,o.platform,o.container,contentSha256,m.memberPath,m.status||'已解析',result.ruleVersion])));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function createBookProcessor() {
  const base=createStatementLedgerProcessor();
  return {...base,bookMode:true,ruleVersion:'book-v1+'+base.ruleVersion,
    async computeResult(input){
      const result=await base.computeResult(input);
      const ctx=input.book;
      if(!ctx)throw new Error('book_context_missing');
      const before=new Set(ctx.previous.map(r=>r.eventId));
      const added=result.tableRows.filter(r=>!before.has(r.eventId)&&!r.excluded&&r.eventType!=='balance_snapshot').length;
      const rejected=result.correctionsRejected?.length||0;
      const fileBytes=await workbook(result,ctx,input.corrections,input.parsedMaterials);
      const msg=[ctx.code+' 第 '+ctx.version+' 版，共 '+input.parsedMaterials.length+' 份材料，新增有效记录 '+added+' 笔。',
        result.summaryText,rejected?'有 '+rejected+' 项修正未能应用，请核对。':'',
        '续记可发「'+ctx.code+' 合进去」，纠正可发「'+ctx.code+' 把交易编号改为餐饮」。'].filter(Boolean);
      return {...result,fileBytes,filename:ctx.code+'-v'+ctx.version+'.xlsx',
        mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',summaryText:msg.join('\n')};
    }
  };
}
