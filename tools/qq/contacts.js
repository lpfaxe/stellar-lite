// QQ 通讯录：好友标准化、合并与白名单开关的纯函数。
// 只做数据变换，不碰磁盘/网络，便于单测与复用（控制台路由与脚本共用）。

const UIN_RE = /^\d{4,15}$/;

export function normalizeFriend(friend) {
  const rawUin = friend?.user_id ?? friend?.uin ?? '';
  const uin = String(rawUin ?? '').trim();
  if (!UIN_RE.test(uin)) return null;
  const rawName = String(friend?.remark || friend?.card || friend?.nickname || friend?.name || '').trim();
  return { uin, name: (rawName || uin).slice(0, 40) };
}

export function normalizeFriends(list) {
  const friends = [];
  const seen = new Set();
  let skipped = 0;
  for (const item of Array.isArray(list) ? list : []) {
    const f = normalizeFriend(item);
    if (!f || seen.has(f.uin)) { skipped += 1; continue; }
    seen.add(f.uin);
    friends.push(f);
  }
  return { friends, skipped };
}

// 合并好友到现有通讯录：保留手填的 relation/allowPrivate，只用好友资料更新名字；
// 不在「一键同步」时删除任何现有联系人（可能是手填的人或群）。
export function mergeContacts(existing, friends, { allowPrivates = [] } = {}) {
  const byUin = new Map();
  for (const c of Array.isArray(existing) ? existing : []) {
    const uin = String(c?.uin ?? '').trim();
    if (!uin) continue;
    byUin.set(uin, { ...c, uin });
  }
  const allow = new Set((Array.isArray(allowPrivates) ? allowPrivates : []).map((v) => String(v)));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const f of Array.isArray(friends) ? friends : []) {
    const prev = byUin.get(f.uin);
    if (!prev) {
      added += 1;
      byUin.set(f.uin, {
        uin: f.uin,
        name: f.name,
        relation: '好友',
        allowPrivate: allow.has(f.uin),
        source: 'qq-sync',
      });
    } else if (String(prev.name || '') !== f.name) {
      updated += 1;
      byUin.set(f.uin, { ...prev, name: f.name, source: prev.source || 'qq-sync' });
    } else {
      unchanged += 1;
    }
  }
  return { contacts: [...byUin.values()], added, updated, unchanged };
}

export function toggleAllowPrivate(allowPrivates, uin, enabled) {
  const id = String(uin ?? '').trim();
  if (!id) return (Array.isArray(allowPrivates) ? allowPrivates : []).map((v) => String(v));
  const list = [];
  for (const v of Array.isArray(allowPrivates) ? allowPrivates : []) {
    const s = String(v ?? '').trim();
    if (s && !list.includes(s)) list.push(s);
  }
  const has = list.includes(id);
  if (enabled && !has) return [...list, id];
  if (!enabled && has) return list.filter((v) => v !== id);
  return list;
}
