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

export function normalizeGroup(group) {
  const rawId = group?.group_id ?? group?.groupId ?? group?.id ?? '';
  const groupId = String(rawId ?? '').trim();
  if (!UIN_RE.test(groupId)) return null;
  const rawName = String(group?.group_remark || group?.group_name || group?.name || '').trim();
  const memberCount = Math.max(0, Number(group?.member_count ?? group?.memberCount) || 0);
  return {
    groupId,
    name: (rawName || groupId).slice(0, 40),
    memberCount,
  };
}

export function normalizeGroups(list) {
  const groups = [];
  const seen = new Set();
  let skipped = 0;
  for (const item of Array.isArray(list) ? list : []) {
    const g = normalizeGroup(item);
    if (!g || seen.has(g.groupId)) { skipped += 1; continue; }
    seen.add(g.groupId);
    groups.push(g);
  }
  return { groups, skipped };
}

// 合并群聊到现有通讯录：保留手填 relation/allowGroup，只用群资料更新群名与人数；不在同步时删掉手填群。
export function mergeGroups(existing, groups, { allowGroups = [] } = {}) {
  const byId = new Map();
  for (const g of Array.isArray(existing) ? existing : []) {
    const groupId = String(g?.groupId ?? g?.group_id ?? g?.uin ?? '').trim();
    if (!groupId) continue;
    byId.set(groupId, { ...g, groupId });
  }
  const allow = new Set((Array.isArray(allowGroups) ? allowGroups : []).map((v) => String(v)));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const g of Array.isArray(groups) ? groups : []) {
    const prev = byId.get(g.groupId);
    const nextMemberCount = Number(g.memberCount) || 0;
    if (!prev) {
      added += 1;
      byId.set(g.groupId, {
        groupId: g.groupId,
        name: g.name,
        memberCount: nextMemberCount,
        relation: '群聊',
        allowGroup: allow.has(g.groupId),
        source: 'qq-sync',
      });
    } else if (String(prev.name || '') !== g.name || Number(prev.memberCount || 0) !== nextMemberCount) {
      updated += 1;
      byId.set(g.groupId, {
        ...prev,
        name: g.name,
        memberCount: nextMemberCount,
        source: prev.source || 'qq-sync',
      });
    } else {
      unchanged += 1;
    }
  }
  return { groups: [...byId.values()], added, updated, unchanged };
}

export function toggleAllowGroup(allowGroups, groupId, enabled) {
  return toggleAllowPrivate(allowGroups, groupId, enabled);
}
