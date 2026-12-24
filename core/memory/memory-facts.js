/** Deterministic direct personal-fact extraction. Full assertion, never a substring. */
const NOISE_VALUE_RE = /^(?:这个|那个|这些|那些|什么|啥|哪样|这样|那样|你|他|她|它|了|的|吗|呢|吃亏|亏|这套|那套|醋|吃醋|惊|吃惊|瘪|吃瘪|苦|素|白食)$/;
const NOISE_SUBSTR_RE = /(?:死你|哈哈哈|嘿嘿嘿|表情包|刚才发|刚刚发|这句|那句|开玩笑|不上当)/;
const OTHER_SUBJECT_RE = /(?:^|[^a-zA-Z0-9])(?:他|她|TA|ta|Ta|你|您|(?:我(?:的)?)?(?:朋友|室友|同事|同学|对象|老公|老婆|爸|妈|爸爸|妈妈|父亲|母亲|哥|哥哥|姐|姐姐|弟|弟弟|妹|妹妹|儿子|女儿|猫|狗|宠物|主子))(?:家|的|们)?(?:生日|生辰|对|吃|不吃|不太|不怎么|讨厌|受不了|忌口|喜欢|不喜欢|爱|住在|家在|老家|手机|电话)/;
const BIRTH=/^(?:我(?:的)?)?(?:生日|生辰)(?:是|在)?\s*(?:(\d{4})\s*(?:年|[-/.])\s*)?(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?$/;
const BIRTH2=/^(?:(\d{4})\s*(?:年|[-/.])\s*)?(\d{1,2})\s*[月\-/.]\s*(\d{1,2})[日号]?(?:是|就是)?我(?:的)?(?:生日|生辰)$/;
const LUNAR=/^(?:我(?:的)?)?(?:生日|生辰)(?:是|在)?\s*(?:农历|阴历)\s*([正一二三四五六七八九十冬腊]{1,2})月(初[一二三四五六七八九十]|[一二三]十|十[一二三四五六七八九]|廿[一二三四五六七八九]|[一二三四五六七八九十]{1,3})日?$/;
export function isDirectAssertionText(raw){
  const s=String(raw||'').normalize('NFKC').trim();
  // A named third person's speech after a colon/comma and a reversed preference
  // are ambiguous as direct current self-facts; do not extract the initial clause alone.
  if(/(?:说|讲|表示|提到|告诉我|称)[：:，,]\s*我/.test(s)||
     /(?:喜欢|爱|过敏|不吃|讨厌).{0,80}(?:但|不过|可是|然而|却).{0,28}(?:不|没|戒|现在)/.test(s))return false;
  return Boolean(s&&s.length<=600&&!/[?？“”「」『』"<>\n\r]|\[CQ:|假如|假设|如果|倘若|假想|假装|举例|例如|比如|据说|听说|转发|引用|转述|别人说|他说|她说|他们说|她们说|人家说|(?:我(?:的)?)?(?:朋友|同学|同事|室友|家人)说|可能|也许|或许|不确定|好像|大概是|开玩笑|这是(?:个|一个)?(?:例子|示例)|不要记|别记|不许记/u.test(s));
}
function cleanDate(m,d,y){
  const mm=Number(m),dd=Number(d),yy=y?Number(y):2000;
  const dt=new Date(Date.UTC(yy,mm-1,dd));
  if(!(mm>=1&&mm<=12&&dd>=1&&Number.isInteger(yy)&&dt.getUTCFullYear()===yy&&dt.getUTCMonth()===mm-1&&dt.getUTCDate()===dd))return '';
  return mm+'月'+dd+'日';
}
export function validCalendarDates(raw){
  const s=String(raw||'').normalize('NFKC');
  for(const m of s.matchAll(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g))if(!cleanDate(m[2],m[3],m[1]))return false;
  for(const m of s.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/g))if(!cleanDate(m[2],m[3],m[1]))return false;
  for(const m of s.matchAll(/([一二三四五六七八九十]{1,3})月([一二三四五六七八九十]{1,3})[日号]/g)){
    if(/(?:农历|阴历)\s*$/.test(s.slice(Math.max(0,m.index-8),m.index)))continue;
    if(!cleanDate(lunarNum(m[1]),lunarNum(m[2])))return false;
  }
  if(/生日|生辰|日期|纪念日|日程|行程|考试|去旅游/.test(s))for(const m of s.matchAll(/(?<![\d/.-])(\d{1,2})[-/.](\d{1,2})(?![\d/.-])/g))if(!cleanDate(m[1],m[2]))return false;
  return true;
}
const tidy=s=>String(s||'').replace(/^[\s，,。.、~～!！?？]+|[\s，,。.、~～!！?？]+$/g,'').trim();
const cleanSlot=s=>String(s||'').normalize('NFKC').replace(/[\s:：]/g,'');
const okValue=s=>s.length>=1&&s.length<=20&&!NOISE_VALUE_RE.test(s)&&!NOISE_SUBSTR_RE.test(s)&&!/^(?:你|他|她|它)/.test(s)&&!/(?:但是|其实|只是|然而|而是|否则|不是|不一定|也不|并不)/.test(s);
function valueAfter(c,re){const m=re.exec(c),v=tidy(m?.[1]);return m&&m.index===0&&m[0].length===c.length&&okValue(v)?v:'';}
function splitFactList(v){
  const items=String(v).split(/(?:和|跟|与|以及|、)+/).map(s=>tidy(s).replace(/^都+|都+$/g,'').trim());
  return items.length<=3&&items.every(okValue)?items:[];
}
function lunarNum(s){
  const d=c=>'正一二三四五六七八九'.indexOf(c);
  if(s==='正')return 1;if(s==='冬')return 11;if(s==='腊')return 12;
  if(s.startsWith('初'))return lunarNum(s.slice(1));
  if(s.startsWith('廿'))return s.length===1?20:20+d(s[1]);
  if(s==='十')return 10;
  if(s.includes('十')){const [a,b]=s.split('十');return (a?d(a):0)>=0?(a?d(a)*10:10)+(b?d(b):0):0;}
  return s.length===1&&d(s)>=1?d(s):0;
}
export function extractFacts(raw){
  const text=String(raw||'').normalize('NFKC').trim();
  if(text.length>400||!isDirectAssertionText(raw)||!validCalendarDates(text))return [];
  const all=[],seen=new Set(),push=f=>{const k=f.kind+'|'+f.label;if(f.label.length<=24&&!seen.has(k)){seen.add(k);all.push(f)}};
  for(const clause of text.split(/[，,。；;!！]+/).map(s=>s.trim()).filter(Boolean)){
    if(OTHER_SUBJECT_RE.test(clause))continue;
    const lunar=LUNAR.exec(clause),birth=BIRTH.exec(clause)||BIRTH2.exec(clause);
    if(lunar){const m=lunarNum(lunar[1]),d=lunarNum(lunar[2]);if(m>=1&&m<=12&&d>=1&&d<=30)push({kind:'birthday',label:'生日',text:'生日是农历'+lunar[1]+'月'+lunar[2],privacy:'private',weight:5});}
    else if(birth){const day=cleanDate(birth[2],birth[3],birth[1]);if(day)push({kind:'birthday',label:'生日',text:'生日是'+day,privacy:'private',weight:5});}
    const allergy=clause.match(/^我(?:对|吃|碰到|闻到)?([^，,。；;!！?？]{1,18}?)(?:都)?(不过敏|过敏)$/);
    if(allergy&&!/(?:不|没|没有|并不|从不)$/.test(allergy[1])){
      for(const item of splitFactList(allergy[1]))push({kind:'allergy',label:'过敏:'+cleanSlot(item),text:'对'+item+allergy[2],privacy:'private',weight:5});
    }
    const food=valueAfter(clause,/^我(?:(?:不太|不怎么|不)(?:吃|喜欢吃|爱吃|能吃)|讨厌吃|受不了|忌口)([^，,。；;!！?？]{1,18})$/);
    if(food){const predicate=clause.slice(1,clause.lastIndexOf(food));for(const item of splitFactList(food))push({kind:'dislike',label:'忌口:'+cleanSlot(item),text:predicate+item,privacy:'private',weight:3});}
    else{
      const neg=valueAfter(clause,/^我(?:不太|不怎么|真不|最不|不)(?:喜欢|爱)([^，,。；;!！?？]{1,16})$/);
      if(neg)push({kind:'dislike',label:'不喜欢:'+cleanSlot(neg),text:clause.slice(1),privacy:'private',weight:3});
    }
    if(!/以前|过去|从前|曾经/.test(clause)&&!/我(?:不太|不怎么|真不|最不|不|没|别)(?:喜欢|爱)/.test(clause)){
      const like=valueAfter(clause,/^我(?:最|很|超|挺|特别)?(?:喜欢|爱|粉)([^，,。；;!！?？]{1,16})$/);
      if(like)push({kind:'like',label:'喜欢:'+cleanSlot(like),text:clause.slice(1),privacy:'normal',weight:3});
    }
    const addr=valueAfter(clause,/^我(?:家)?(?:住在|家在|老家在)([^，,。；;!！?？]{2,16})$/);
    if(addr)push({kind:'address',label:'地址',text:clause.slice(1),privacy:'secret',weight:4});
    const phone=valueAfter(clause,/^我(?:的)?(?:手机|电话|手机号|电话号码)(?:是|为)?\s*([0-9][0-9\-\s]{5,18})$/);
    if(phone)push({kind:'contact',label:'联系方式',text:'手机 '+phone.replace(/\s+/g,''),privacy:'secret',weight:4});
    const nick=clause.match(/^(?:(?:平时|大家|朋友|以后)(?:都|直接)?){0,3}(?:叫我|喊我)([^，,。；;!！?？]{1,10}?)(?:就行|就好|吧|好了|可以|啦)?$/);
    if(nick){const v=tidy(nick[1]);if(v&&v!=='自己'&&!NOISE_VALUE_RE.test(v)&&!NOISE_SUBSTR_RE.test(v))push({kind:'nickname',label:'称呼',text:'叫他/她「'+v+'」',privacy:'normal',weight:3});}
  }
  return all;
}
export function looksFactful(raw){const s=String(raw||'');return s.length>=3&&/生日|生辰|过敏|不吃|能吃|爱吃|讨厌|受不了|忌口|喜欢|不喜欢|爱|粉|住在|家在|老家|手机|电话|叫我|喊我|称呼|纪念日|结婚/.test(s);}
