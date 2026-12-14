// 控制台预算展示：总花费包含主人直接聊天，但限额进度只看计入限额的部分。
export function budgetFigures(cost = {}) {
  const totalRaw = Number(cost.totalCostCny);
  const total = Number.isFinite(totalRaw) ? totalRaw : 0;
  const limitRaw = Number(cost.dailyLimitCny);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 0;
  const hasLimited = typeof cost.limitedCostCny === 'number' && Number.isFinite(cost.limitedCostCny);
  const limited = hasLimited ? cost.limitedCostCny : total;
  const ownerRaw = Number(cost.ownerChatCostCny);
  const ownerChat = Number.isFinite(ownerRaw) ? ownerRaw : 0;
  const ratioRaw = Number(cost.ratio);
  const ratio = hasLimited
    ? (Number.isFinite(ratioRaw) ? ratioRaw : (limit > 0 ? limited / limit : 0))
    : (limit > 0 ? total / limit : (Number.isFinite(ratioRaw) ? ratioRaw : 0));
  const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  return { total, limit, limited, ownerChat, ratio, pct };
}
