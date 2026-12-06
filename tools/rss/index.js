import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../../core/config.js';
import { safeFetch } from '../../core/security/safe-fetch.js';

function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tagValue(block, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
  return m ? decodeXml(m[1]) : '';
}

export function parseFeedXml(xmlText, sourceUrl = '') {
  const xml = String(xmlText || '');
  const items = [];
  const feedTitle = tagValue(xml, 'title') || sourceUrl;

  // RSS 2.0 <item>
  const rssItems = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const raw of rssItems) {
    const title = tagValue(raw, 'title');
    const link = tagValue(raw, 'link');
    const guid = tagValue(raw, 'guid') || link || title;
    const pubDate = tagValue(raw, 'pubDate') || tagValue(raw, 'dc:date');
    const desc = tagValue(raw, 'description') || tagValue(raw, 'content:encoded');
    if (title || link) {
      items.push({
        id: crypto.createHash('sha1').update(`${sourceUrl}|${guid}`).digest('hex').slice(0, 12),
        guid,
        title: title.slice(0, 160),
        link,
        pubDate,
        summary: desc.slice(0, 260),
      });
    }
  }

  // Atom <entry>
  if (!items.length) {
    const atomEntries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
    for (const raw of atomEntries) {
      const title = tagValue(raw, 'title');
      const linkAttr = /<link[^>]+href=["']([^"']+)["']/i.exec(raw);
      const link = linkAttr ? decodeXml(linkAttr[1]) : tagValue(raw, 'link');
      const idVal = tagValue(raw, 'id') || link || title;
      const pubDate = tagValue(raw, 'updated') || tagValue(raw, 'published');
      const summary = tagValue(raw, 'summary') || tagValue(raw, 'content');
      if (title || link) {
        items.push({
          id: crypto.createHash('sha1').update(`${sourceUrl}|${idVal}`).digest('hex').slice(0, 12),
          guid: idVal,
          title: title.slice(0, 160),
          link,
          pubDate,
          summary: summary.slice(0, 260),
        });
      }
    }
  }

  return { feedTitle, items };
}

export class RssStore {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'rss.json');
  }

  load() {
    if (!fs.existsSync(this.file)) {
      return { feeds: [], seenIds: [], itemsCache: [] };
    }
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        feeds: Array.isArray(d?.feeds) ? d.feeds : [],
        seenIds: Array.isArray(d?.seenIds) ? d.seenIds : [],
        itemsCache: Array.isArray(d?.itemsCache) ? d.itemsCache : [],
      };
    } catch {
      return { feeds: [], seenIds: [], itemsCache: [] };
    }
  }

  save(data) {
    atomicWriteJson(this.file, {
      feeds: (data.feeds || []).slice(0, 50),
      seenIds: (data.seenIds || []).slice(-600),
      itemsCache: (data.itemsCache || []).slice(0, 120),
      updatedAt: Date.now(),
    });
  }

  addFeed({ url, name = '', category = '默认' }) {
    const u = new URL(String(url || '').trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error('订阅地址仅支持 http/https');
    const data = this.load();
    const id = 'rss-' + crypto.createHash('sha1').update(u.toString()).digest('hex').slice(0, 8);
    const next = {
      id,
      url: u.toString(),
      name: String(name || u.hostname).slice(0, 60),
      category: String(category || '默认').slice(0, 30),
      addedAt: Date.now(),
    };
    data.feeds = [next, ...data.feeds.filter((f) => f.url !== next.url)];
    this.save(data);
    return next;
  }

  removeFeed(idOrUrl) {
    const target = String(idOrUrl || '').trim();
    const data = this.load();
    const before = data.feeds.length;
    data.feeds = data.feeds.filter((f) => f.id !== target && f.url !== target);
    this.save(data);
    return { ok: true, removed: before - data.feeds.length };
  }

  async pollAll({ limitPerFeed = 5, markSeen = true, fetcher = null } = {}) {
    const data = this.load();
    const seen = new Set(data.seenIds);
    const freshItems = [];
    const errors = [];

    for (const feed of data.feeds) {
      try {
        const res = typeof fetcher === 'function'
          ? await fetcher(feed.url)
          : await safeFetch(feed.url, { maxChars: 250 * 1024, timeoutMs: 12000 });
        const parsed = parseFeedXml(res.body, feed.url);
        for (const item of parsed.items.slice(0, limitPerFeed)) {
          const rec = { ...item, feedId: feed.id, feedName: feed.name || parsed.feedTitle, fetchedAt: Date.now() };
          if (!seen.has(item.id)) {
            freshItems.push(rec);
            if (markSeen) seen.add(item.id);
          }
        }
      } catch (err) {
        errors.push({ feedId: feed.id, url: feed.url, error: err?.message ?? String(err) });
      }
    }

    if (freshItems.length) {
      data.seenIds = [...seen];
      data.itemsCache = [...freshItems, ...(data.itemsCache || [])].slice(0, 120);
      this.save(data);
    }
    return { feedsCount: data.feeds.length, newCount: freshItems.length, newItems: freshItems, errors };
  }
}

export function createRssTool({ paths, getConfig }) {
  const store = new RssStore(paths.stateDir);
  return async function executeRss(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (cfg.rss?.enabled === false) throw new Error('RSS 订阅工具已被控制台关闭');
    const act = String(args.action || 'list_feeds').trim().toLowerCase();

    if ((act === 'add_feed' || act === 'remove_feed') && ctx && ctx.isOwner === false) {
      throw new Error('权限不足：增删 RSS 订阅源仅限主人会话执行');
    }

    if (act === 'list_feeds') {
      const st = store.load();
      return { feeds: st.feeds, recentItems: st.itemsCache.slice(0, Number(args.limit) || 12) };
    }
    if (act === 'add_feed') {
      return { ok: true, feed: store.addFeed({ url: args.url, name: args.name, category: args.category }) };
    }
    if (act === 'remove_feed') {
      return store.removeFeed(args.id || args.url);
    }
    if (act === 'fetch' || act === 'digest') {
      return await store.pollAll({ limitPerFeed: Number(args.limit) || 5, markSeen: args.markSeen !== false });
    }
    throw new Error(`未知 rss 动作：${act}`);
  };
}
