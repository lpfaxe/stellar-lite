/**
 * 从聊天原文里抽「人物事实」（生日、忌口、过敏、称呼、住址、联系方式）。
 *
 * 为什么用确定性正则 + 一张小表，而不是让模型抽：
 *  · 抽事实是「宁可漏、不能错」的活。模型把「A 的生日」记到 B 名下、或把玩笑当事实，
 *    比漏掉十条都难收拾（她会在错误的日子祝生日）。正则只会漏，不会编。
 *  · 复核模型（memory-worker 的 review）仍然可以补：它走 upsertFact(source='review')，
 *    优先级低于人工，高于这里。
 *
 * 归属规则（最重要）：**只认第一人称**。「我生日是1月1」「生日是1月1」（这条消息本来就
 * 是他在说他自己）算；「他生日是1月1」不算 —— 那种句子属于别人，抽出来会挂错人。
 *
 * 隐私默认值：联系方式和住址 secret，生日/过敏 private，喜好/称呼 normal。
 * 主人在面板里可以改；注入时按级过滤（见 memory-db.js 的 formatFactsForModel）。
 */

const MONTH_DAY = '(\\d{1,2})\\s*[月\\-/\\.]\\s*(\\d{1,2})\\s*[日号]?';
const BIRTH = new RegExp('(?:我(?:的)?)?(?:生日|生辰)(?:是|在)?\\s*(?:\\d{4}\\s*年\\s*)?' + MONTH_DAY);
const BIRTH2 = new RegExp('(?:\\d{4}\\s*年\\s*)?' + MONTH_DAY + '(?:是|就?是)?我(?:的)?(?:生日|生辰)');
const LUNAR_BIRTH = /(?:我(?:的)?)?(?:生日|生辰)(?:是|在)?\s*(?:农历|阴历)\s*([正一二三四五六七八九十冬腊]{1,2}月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|二十|廿[一二三四五六七八九]|[一二三]十|[一二三四五六七八九十]{1,3})日?)/;

const OTHER_SUBJECT_RE = /(?:^|[^a-zA-Z0-9])(?:他|她|TA|ta|Ta|你|您|(?:我(?:的)?)?(?:朋友|室友|同事|同学|对象|老公|老婆|爸|妈|爸爸|妈妈|父亲|母亲|哥|哥哥|姐|姐姐|弟|弟弟|妹|妹妹|儿子|女儿|猫|狗|宠物|主子))(?:家|的|们)?(?:生日|生辰|对|吃|不吃|不太|不怎么|讨厌|受不了|忌口|喜欢|不喜欢|爱|住在|家在|老家|手机|电话)/;
const NOISE_VALUE_RE = /^(?:这个|那个|这些|那些|什么|啥|哪样|这样|那样|你|他|她|它|了|的|吗|呢|吃亏|亏|这套|那套|醋|吃醋|惊|吃惊|瘪|吃瘪|苦|素|白食)$/;
const NOISE_SUBSTR_RE = /(?:死你|哈哈哈|嘿嘿嘿|表情包|刚才发|刚刚发|这句|那句|开玩笑|不上当)/;

function cleanDate(m, d) {
  const mm = Number(m);
  const dd = Number(d);
  if (!(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return '';
  return mm + '月' + dd + '日';
}

function tidy(text) {
  return String(text || '')
    .replace(/^[\s，,。.、~～!！?？]+/, '')
    .replace(/[\s，,。.、~～]+$/, '')
    .replace(/[。！？!?]+/g, '')
    .trim();
}

function cleanSlot(v) {
  return String(v || '').replace(/[\s:：]/g, '').slice(0, 12);
}

function splitFactList(val) {
  return String(val || '')
    .split(/(?:和|跟|与|以及|、)+/)
    .map((s) => tidy(s).replace(/^都+|都+$/g, '').trim())
    .filter((s) => s.length >= 2 && !NOISE_VALUE_RE.test(s) && !NOISE_SUBSTR_RE.test(s))
    .slice(0, 3);
}

/** 抽一条「我喜欢/不吃/过敏」这类，值长度收在 2~20 字，避免把整段话吃进去。 */
function valueAfter(text, re) {
  const m = re.exec(text);
  if (!m) return '';
  const v = tidy(m[1]).slice(0, 20);
  if (v.length < 2) return '';
  if (NOISE_VALUE_RE.test(v) || NOISE_SUBSTR_RE.test(v)) return '';
  if (/^(?:你|他|她|它)/.test(v)) return '';
  return v;
}

function extractClauseFacts(clause, fullText) {
  const out = [];
  if (!clause || OTHER_SUBJECT_RE.test(clause)) return out;

  const mLunar = LUNAR_BIRTH.exec(clause);
  if (mLunar) {
    out.push({ kind: 'birthday', label: '生日', text: '生日是农历' + mLunar[1], privacy: 'private', weight: 5 });
  } else {
    const m1 = BIRTH.exec(clause) || BIRTH2.exec(clause);
    if (m1) {
      const day = cleanDate(m1[1], m1[2]);
      if (day) out.push({ kind: 'birthday', label: '生日', text: '生日是' + day, privacy: 'private', weight: 5 });
    }
  }

  // 过敏（放最前：支持「对A和B都过敏」拆成多槽位，不互相覆盖）
  const allergyRaw = valueAfter(clause, /我(?:对|吃|碰到|闻到)?([^，,。；;!！?？]{1,18}?)都?过敏/);
  if (allergyRaw) {
    const items = splitFactList(allergyRaw);
    for (const item of items.length ? items : [allergyRaw]) {
      out.push({ kind: 'allergy', label: '过敏:' + cleanSlot(item), text: '对' + item + '过敏', privacy: 'private', weight: 5 });
    }
  }

  // 忌口/讨厌（放喜欢前：先拦截「不太能吃/忌口/不喜欢」）
  const foodDislike = valueAfter(clause, /我(?:(?:不太|不怎么|不)(?:吃|喜欢吃|爱吃|能吃)|讨厌吃|受不了|忌口)([^，,。；;!！?？]{1,18})/);
  if (foodDislike) {
    const items = splitFactList(foodDislike);
    for (const item of items.length ? items : [foodDislike]) {
      out.push({ kind: 'dislike', label: '忌口:' + cleanSlot(item), text: '不吃' + item, privacy: 'private', weight: 3 });
    }
  } else {
    const genDislike = valueAfter(clause, /我(?:不太|不怎么|真不|最不|不)(?:喜欢|爱)([^，,。；;!！?？]{2,16})/);
    if (genDislike) {
      out.push({ kind: 'dislike', label: '不喜欢:' + cleanSlot(genDislike), text: '不喜欢' + genDislike, privacy: 'private', weight: 3 });
    }
  }

  // 喜好（排除「以前喜欢…现在戒了」等过去时与否定式）
  const isPastReversed = /以前/.test(clause) || /以前.{0,20}(?:喜欢|爱|常).*(?:现在|已经|早就)(?:戒|不了|不|改)/.test(fullText);
  if (!isPastReversed && !/我(?:不太|不怎么|真不|最不|不|没|别)(?:喜欢|爱)/.test(clause)) {
    const likeVal = valueAfter(clause, /我(?:最|很|超|挺|特别)?(?:喜欢|爱|粉)([^，,。；;!！?？]{1,16})/);
    if (likeVal) {
      out.push({ kind: 'like', label: '喜欢:' + cleanSlot(likeVal), text: '喜欢' + likeVal, privacy: 'normal', weight: 3 });
    }
  }

  const addrVal = valueAfter(clause, /我(?:家)?(?:住在|家在|老家在)([^，,。；;!！?？]{2,16})/);
  if (addrVal) {
    out.push({ kind: 'address', label: '地址', text: '住在' + addrVal, privacy: 'secret', weight: 4 });
  }

  const phoneVal = valueAfter(clause, /我(?:的)?(?:手机|电话|手机号|电话号码)(?:是|为)?\s*([0-9][0-9\-\s]{5,18})/);
  if (phoneVal) {
    out.push({ kind: 'contact', label: '联系方式', text: '手机 ' + phoneVal.replace(/\s+/g, ''), privacy: 'secret', weight: 4 });
  }

  const nickM = /(?:(?:平时|大家|朋友|以后)(?:都|直接)?)?(?:叫我|喊我)([^，,。；;!！?？]{1,10}?)(?:就行|就好|吧|好了|可以|啦|$)/.exec(clause);
  if (nickM) {
    const nick = tidy(nickM[1]);
    if (nick.length >= 1 && !NOISE_VALUE_RE.test(nick) && !NOISE_SUBSTR_RE.test(nick) && nick !== '自己') {
      out.push({ kind: 'nickname', label: '称呼', text: '叫他/她「' + nick + '」', privacy: 'normal', weight: 3 });
    }
  }

  return out;
}

/**
 * 抽事实。返回数组（通常 0~3 条）。
 * @param {string} raw 一条消息的正文
 */
export function extractFacts(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 400) return [];
  const out = [];
  const seen = new Set();
  const push = (f) => {
    const key = f.kind + '|' + f.label;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  const clauses = text.split(/[，,。；;!！?？]+/).map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    for (const f of extractClauseFacts(clause, text)) {
      push(f);
    }
  }
  return out;
}

/** 一条消息值不值得再抽（挡住「嗯嗯」「哈哈哈」这类）。 */
export function looksFactful(raw) {
  const text = String(raw || '');
  if (text.length < 3) return false;
  return /生日|生辰|过敏|不吃|能吃|爱吃|讨厌|受不了|忌口|喜欢|不喜欢|爱|粉|住在|家在|老家|手机|电话|叫我|喊我|称呼|纪念日|结婚/.test(text);
}
