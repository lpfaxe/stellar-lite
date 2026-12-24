// Console-only projection. Bound the index walks before filtering or ranking.
const fields = `id, conversation_key, substr(title,1,96) AS title, life_state, suppressed,
  tier, ended_at, activation, hit_count, last_hit_at, dreamed_at, superseded_by`;
const preview = text => String(text || '').replace(/(?:sk-[a-z0-9_-]{8,}|https?:\/\/\S+|\b\d{7,}\b)/gi, '…')
  .replace(/[\u0000-\u001f]/g, ' ').slice(0, 80);

function topic(row) {
  return {
    id: row.id, title: preview(row.title), type: 'topic',
    state: row.superseded_by ? 'superseded' : row.life_state,
    at: row.ended_at, activation: row.activation, hits: row.hit_count, lastHit: row.last_hit_at,
    pending: row.tier === 'daily' && !row.dreamed_at && !row.superseded_by && row.life_state !== 'superseded',
  };
}
function fact(row) {
  return { id: String(row.id), title: preview(row.label), state: row.claim_status, type: 'fact', at: row.updated_at, revision: row.claim_revision };
}
function terms(title) {
  const tokens = new Set();
  for (const word of title.toLowerCase().match(/[a-z]{3,}|[\u4e00-\u9fa5]{2,}/g) || []) {
    if (/^[a-z]/.test(word)) tokens.add(word);
    else for (let i = 1; i < word.length; i++) tokens.add(word.slice(i-1,i+1));
  }
  return tokens;
}
function matches(selected, topics) {
  const words = terms(selected.title);
  return topics.filter(t => (selected.type !== 'topic' || t.id !== selected.id) && t.state !== 'superseded')
    .map(t => ({ ...t, shared: [...terms(t.title)].filter(word => words.has(word)) }))
    .filter(t => t.shared.length).sort((a,b) => b.shared.length - a.shared.length || b.at - a.at).slice(0,6);
}

export function memoryLinks(db, ownerId, { type = 'topic', id = '' } = {}) {
  const owner = String(ownerId || '').trim();
  if (!owner) return { topics: [], facts: [], pending: [], unconfigured: true };
  const visible = r => r && !r.suppressed && r.conversation_key === 'private:' + owner;
  const byId = key => db.prepare('SELECT ' + fields + ' FROM topic WHERE id=? AND owner_id=?').get(key, owner);
  const allowedFact = r => r && ['normal','private'].includes(r.privacy);
  if (id && type === 'fact' && (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id)))) return null;
  const recent = db.prepare('SELECT ' + fields + ' FROM topic INDEXED BY idx_topic_cat WHERE owner_id=? AND tier=? ORDER BY ended_at DESC LIMIT 48');
  const sample = [...recent.all(owner, 'daily'), ...recent.all(owner, 'important')];
  const states = db.prepare('SELECT ' + fields + ' FROM topic INDEXED BY idx_topic_life WHERE owner_id=? AND life_state=? ORDER BY activation DESC LIMIT 12');
  for (const state of ['cold','active','superseded','probation']) sample.push(...states.all(owner, state));
  const topics = [...new Map(sample.filter(visible).map(row => [row.id, topic(row)])).values()].sort((a,b) => b.at - a.at);
  const factFields = 'id, substr(label,1,50) AS label, privacy, updated_at, claim_status, claim_revision';
  const facts = db.prepare('SELECT ' + factFields + ' FROM fact INDEXED BY idx_fact_owner WHERE owner_id=? ORDER BY weight DESC, updated_at DESC LIMIT 64')
    .all(owner).filter(allowedFact).map(fact).sort((a,b) => b.at - a.at);
  const result = { topics, facts, pending: topics.filter(t => t.pending).slice(0,8).map(t => t.id) };
  if (!id) return result;
  if (type === 'fact') {
    const f = db.prepare('SELECT ' + factFields + ' FROM fact WHERE owner_id=? AND id=?').get(owner, Number(id));
    if (!allowedFact(f)) return null;
    result.selected = fact(f);
    // Never return evidence excerpts, message IDs, secret revisions or conversation keys.
    result.chain = db.prepare(`SELECT revision_no, status, relation, created_at, substr(value_text,1,80) AS value_text, privacy
      FROM memory_claim_revision WHERE claim_id=? AND owner_id=? ORDER BY revision_no DESC LIMIT 16`)
      .all(f.id,owner).filter(allowedFact).map(r => ({
        revision:r.revision_no, state:r.status, relation:r.relation, at:r.created_at, title:preview(r.value_text),
      }));
  } else {
    let row = byId(id);
    if (!visible(row)) return null;
    result.selected = topic(row);
    result.chain = [];
    const seen = new Set();
    while (visible(row) && !seen.has(row.id) && seen.size < 12) {
      result.chain.push(topic(row));
      seen.add(row.id);
      row = row.superseded_by ? byId(row.superseded_by) : null;
    }
  }
  result.related = matches(result.selected, topics);
  return result;
}
