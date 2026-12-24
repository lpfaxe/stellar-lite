// 旧社交种子已由生活行动闭环取代。仅保留历史 JSONL 的只读查询；
// 不生成、不打分、不排队、不写回，也不消费已保存的研究分享卡。
import fs from 'node:fs';
import path from 'node:path';
const DAY_MS = 24 * 3600_000;
export const SOCIAL_SEED_JOURNAL_FILE = 'social-seed-journal.jsonl';
export class SocialSeedJournal {
  constructor({ stateDir = '', file = '', now = () => Date.now() } = {}) {
    this.file = file || (stateDir ? path.join(stateDir, SOCIAL_SEED_JOURNAL_FILE) : '');
    this.now = typeof now === 'function' ? now : () => Date.now();
  }

  listRecent({ now = this.now(), days = 7 } = {}) {
    if (!this.file || !fs.existsSync(this.file)) return [];
    const from = Number(now) - Math.max(1, Number(days) || 7) * DAY_MS;
    const out = [];
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const row = JSON.parse(trimmed);
          if (Number(row?.at) >= from && Number(row?.at) <= Number(now) + 60_000) out.push(row);
        } catch {}
      }
    } catch {
      return [];
    }
    return out;
  }

}
