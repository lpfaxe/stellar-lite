import test from 'node:test';
import assert from 'node:assert/strict';
import * as spend from '../console/public/js/pages/spend.js';
import {homeViewHtml,homeViewModel} from '../console/public/js/pages/home.js';
const row=(day,activity,amount,calls=1)=>({day,activity,channel:'fixture',peer:'fixture',amount,calls,hit:40,miss:10,out:6,hitFee:1,missFee:1,outFee:1});
const report={from:'2026-12-28',to:'2027-01-03',unknown:0,recovered:0,cells:[row('2026-12-28','聊天与回复',1234567),row('2026-12-28','网页检索',500000),row('2026-12-30','聊天与回复',0),row('2027-01-03','可视化制图',2)]};
test('账单投影七个日期从源日期生成，合并同一天整数微元，真实零和缺记录区别',()=>{
 const vm=spend.buildSpendOverview(report);
 assert.equal(vm.daily.length,7);assert.deepEqual(vm.daily.map(d=>[d.day,d.amount]),[['2026-12-28',1734567],['2026-12-29',null],['2026-12-30',0],['2026-12-31',null],['2027-01-01',null],['2027-01-02',null],['2027-01-03',2]]);
 assert.equal(vm.total.amount,1734569);assert.equal(vm.total.calls,4);assert.equal(vm.recordedDays,3);
 assert.equal(vm.byActivity.reduce((n,d)=>n+d.amount,0),vm.total.amount);
 const html=spend.spendOverviewHtml(vm);
 assert.match(html,/¥1\.734569/);assert.match(html,new RegExp('width:'+ (1234567/1734569*100).toFixed(5)+'%'));assert.match(html,/data-kind="missing"/);assert.match(html,/data-kind="zero"/);assert.match(html,/aria-label="[^\"]+无记录/);assert.match(html,/¥0\.000002/);
});
test('空账单不伪造总额零/缓存命中，已记录零仍为0，所有用途汇总无漏算，非法数据拒绝',()=>{
 const empty=spend.buildSpendOverview({...report,cells:[]});assert.equal(empty.total,null);assert.match(spend.spendOverviewHtml(empty),/没有可用的费用记录/);
 const zero=spend.buildSpendOverview({...report,cells:[row('2026-12-29','零价请求',0)]});assert.equal(zero.total.amount,0);assert.equal(zero.recordedDays,1);assert.match(spend.spendOverviewHtml(zero),/¥0\.000000/);
 const multi=spend.buildSpendOverview({...report,cells:Array.from({length:7},(_,i)=>row('2026-12-28',i===0?'<script>unsafe':'用途'+i,i+1))});
 assert.equal(multi.byActivity.length,5);assert.equal(multi.byActivity.reduce((n,d)=>n+d.amount,0),28);assert.doesNotMatch(spend.spendOverviewHtml(multi),/<script>unsafe/);
 assert.throws(()=>spend.buildSpendOverview({...report,cells:[{...row('2026-12-28','x',1),amount:null}]}));
 assert.throws(()=>spend.buildSpendOverview({...report,from:'2026-02-31'}));
});
test('首页默认展示图表和最新概览，历史报告和详细动机默认折叠但数据仍在',()=>{
 const status={instance:{selfName:'合成角色',accent:'#3694e0'},autonomy:{state:'progress',headline:'核对完成',journal:{today:{progress:2},recent:[{outcome:'progress',title:'最新进展',reason:'确认',at:2},{outcome:'progress',title:'此前结果',reason:'保存',at:1}]},activity:{records:[{id:'fixture-r1',title:'保留的报告',outcome:'progress',nextOrStop:'不要删除证据'}]}}};
 const html=homeViewHtml(homeViewModel(status,{},100),status,{});
 assert.match(html,/<section[^>]+data-spend-card/);assert.match(html,/<details[^>]+data-report-fold/);
 assert.doesNotMatch(html,/<details[^>]*(?:open[^>]*data-report-fold|data-report-fold[^>]*\bopen\b)/);
 assert.match(html,/<details[^>]+data-motivation-fold/);assert.match(html,/保留的报告/);assert.match(html,/不要删除证据/);
 assert.deepEqual([...html.matchAll(/data-home-section="([^"]+)"/g)].map(m=>m[1]),['doing','why','next','results']);
});
