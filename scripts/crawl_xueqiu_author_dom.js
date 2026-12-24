#!/usr/bin/env node
// 三作者雪球主页 DOM 抓取：像普通阅读一样打开主页、逐屏滚动、读取已渲染帖子。
// 不调用 user_timeline API。页面进入风控提示时立即记录 2 小时冷却并退出。
const fs = require('fs');
const path = require('path');
const { mergePost, needsFull } = require('./crawl_integrity');
const { assertReady, recordBlock, throwIfException } = require('./access_cooldown');

const CDP = process.env.XQ_CDP || 'http://127.0.0.1:9222';
const ROOT = path.resolve(__dirname, '..');
const uids = process.argv.slice(2).filter(x => /^\d+$/.test(x));
if (!uids.length) {
  console.error('用法: node scripts/crawl_xueqiu_author_dom.js <uid> [uid...]');
  process.exit(1);
}
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const dayStart = Date.parse(`${today}T00:00:00+08:00`);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pause = (min = 2200, max = 4200) => sleep(min + Math.floor(Math.random() * (max - min + 1)));

(async () => {
  assertReady('xueqiu');
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const page = list.find(x => x.type === 'page');
  if (!page) throw new Error('没有页面，先 xq-browser start');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise(resolve => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
    }
  };
  await new Promise(resolve => { ws.onopen = resolve; });
  await send('Page.enable');

  try {
    for (const uid of uids) {
      await send('Page.navigate', { url: `https://xueqiu.com/u/${uid}` });
      await pause(5000, 8000);
      const expression = `(async () => {
        const UID = ${JSON.stringify(uid)};
        const DAY_START = ${dayStart};
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const pageText = () => (document.body && document.body.innerText || '').slice(0, 2500);
        const blocked = () => /访问提示|请求异常已被安全策略拦截|滑动验证|安全验证/.test((document.title || '') + '\\n' + pageText());
        if (blocked()) return { ok: false, blocked: true, title: document.title || '' };

        const parseTime = (raw, attrs) => {
          const candidates = [...attrs, raw].filter(Boolean).map(x => String(x).trim());
          for (const value of candidates) {
            let m;
            if ((m = value.match(/(20\\d{2})[-\\/]([01]?\\d)[-\\/]([0-3]?\\d)[ T]([0-2]?\\d):([0-5]\\d)(?::([0-5]\\d))?/))) {
              return Date.parse(
                String(m[1]).padStart(4, '0') + '-' + String(m[2]).padStart(2, '0') + '-' +
                String(m[3]).padStart(2, '0') + 'T' + String(m[4]).padStart(2, '0') + ':' +
                String(m[5]).padStart(2, '0') + ':' + String(m[6] || '00').padStart(2, '0') + '+08:00'
              );
            }
            if ((m = value.match(/(?:今天\\s*)?([0-2]?\\d):([0-5]\\d)/)) && /今天/.test(value)) {
              return DAY_START + Number(m[1]) * 3600000 + Number(m[2]) * 60000;
            }
            if ((m = value.match(/(?:^|\\s)([01]?\\d)-([0-3]?\\d)\\s+([0-2]?\\d):([0-5]\\d)/))) {
              return Date.parse(${JSON.stringify(today.slice(0, 4))} + '-' + String(m[1]).padStart(2, '0') + '-' +
                String(m[2]).padStart(2, '0') + 'T' + String(m[3]).padStart(2, '0') + ':' + String(m[4]).padStart(2, '0') + ':00+08:00');
            }
            if ((m = value.match(/(\\d+)\\s*秒前/))) return Date.now() - Number(m[1]) * 1000;
            if ((m = value.match(/(\\d+)\\s*分钟前/))) return Date.now() - Number(m[1]) * 60000;
            if ((m = value.match(/(\\d+)\\s*小时前/))) return Date.now() - Number(m[1]) * 3600000;
            if (/昨天/.test(value)) return DAY_START - 3600000;
            if (/前天/.test(value)) return DAY_START - 90000000;
          }
          return null;
        };

        const collect = () => {
          const rows = [];
          for (const article of document.querySelectorAll('article.timeline__item')) {
            const links = [...article.querySelectorAll('a')];
            const postLink = links.find(a => new RegExp('^/' + UID + '/\\\\d+$').test(a.getAttribute('href') || '')) ||
              links.find(a => /^\\/\\d+\\/\\d+$/.test(a.getAttribute('href') || ''));
            if (!postLink) continue;
            const href = postLink.getAttribute('href') || '';
            const parts = href.split('/').filter(Boolean);
            const sid = parts.at(-1);
            const timeLink = links.find(a => /秒前|分钟前|小时前|昨天|前天|今天|20\\d{2}[-/]|\\d{1,2}-\\d{1,2}\\s+\\d{1,2}:\\d{2}/.test((a.innerText || '') + ' ' + (a.title || '')));
            const rawTime = (timeLink && timeLink.innerText || postLink.innerText || '').trim();
            const attrs = [];
            for (const node of [timeLink, postLink]) if (node) {
              for (const key of ['title', 'datetime', 'data-time', 'data-created-at']) attrs.push(node.getAttribute(key));
            }
            const created = parseTime(rawTime, attrs);
            const controls = [...article.querySelectorAll('a.timeline__item__control')].filter(a => !/item__min/.test(a.className));
            const number = node => Number((((node && node.innerText) || '').match(/\\d+/) || [0])[0]);
            const text = ((article.querySelector('.timeline__item__content') || article).innerText || '').replace(/\\s+/g, ' ').trim();
            const images = [...article.querySelectorAll('.timeline__item__content img')].map(img => img.currentSrc || img.src).filter(Boolean);
            rows.push({
              id: String(sid), created_ms: created, created_at: created ? new Date(created).toISOString() : null,
              kind: /转发|回复@/.test(text.slice(0, 20)) ? 'retweet' : 'status',
              url: 'https://xueqiu.com/' + UID + '/' + sid, text, text_truncated: /展开全文|\\.\\.\\.$|…$/.test(text),
              likes: number(controls[2]), comments: number(controls[1]), retweets: number(controls[0]),
              pics: images, time_text: rawTime,
            });
          }
          return rows;
        };

        window.scrollTo(0, 0);
        await sleep(1200);
        // 在列表页原地展开，不为每条帖子另开详情页。
        for (const control of [...document.querySelectorAll('article.timeline__item a, article.timeline__item button')]) {
          if (/^(展开|查看)?全文$/.test((control.innerText || '').trim())) {
            control.click();
            await sleep(500 + Math.floor(Math.random() * 700));
          }
        }
        let rows = collect(), stable = 0;
        // 边界只看“页面最底部那条”：DOM 顺序是新→旧，正常滚到底时最后一条才代表已翻过当天。
        // 顶部置顶的昨天老帖不再误触发“已翻到昨天”（2026-12-24 踩过：新人/斯托伯被置顶帖骗停在一屏内）。
        const bottomOld = (arr) => {
          if (!arr.length) return false;
          const last = arr[arr.length - 1];
          return !!(last.created_ms && last.created_ms < DAY_START);
        };
        let reachedOld = bottomOld(rows);
        for (let round = 0; round < 60 && !reachedOld; round++) {
          window.scrollBy({ top: Math.max(600, Math.floor(innerHeight * (0.80 + Math.random() * 0.20))), behavior: 'smooth' });
          await sleep(2400 + Math.floor(Math.random() * 2000));
          if (blocked()) return { ok: false, blocked: true, title: document.title || '' };
          for (const control of [...document.querySelectorAll('article.timeline__item a, article.timeline__item button')]) {
            if (/^(展开|查看)?全文$/.test((control.innerText || '').trim())) {
              control.click();
              await sleep(500 + Math.floor(Math.random() * 700));
            }
          }
          const next = collect();
          stable = next.length === rows.length ? stable + 1 : 0;
          rows = next;
          reachedOld = bottomOld(rows);
          if (stable >= 6) break;
        }
        const todayRows = rows.filter(x => x.created_ms >= DAY_START && x.created_ms < DAY_START + 86400000);
        return { ok: true, title: document.title || '', reachedOld, total: rows.length, today: todayRows };
      })()`;
      const evaluated = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      throwIfException(evaluated);
      const result = evaluated?.result?.value;
      if (result?.blocked) {
        throw new Error('CRAWL_ACCESS ' + JSON.stringify({ status: 200, kind: 'waf', retryAfter: null, observedAt: Date.now(), pageTitle: result.title || null }));
      }
      if (!result?.ok || !result.total) throw new Error(`[${uid}] DOM没有读到作者帖子，未覆盖旧数据`);

      const dir = path.join(ROOT, 'data', 'xueqiu', uid);
      const file = path.join(dir, `${today}.json`);
      fs.mkdirSync(dir, { recursive: true });
      const fresh = result.today || [];
      const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { posts: [] };
      const byId = new Map((previous.posts || []).map(post => [String(post.id), post]));
      for (const post of fresh) byId.set(String(post.id), mergePost(byId.get(String(post.id)), post));
      const posts = [...byId.values()].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const stop = result.reachedOld ? 'reached-yesterday' : 'dom-stable';
      const record = {
        ...previous, user_id: uid, profile_url: `https://xueqiu.com/u/${uid}`, window: 'today', posts,
        crawled_at_beijing: new Date().toISOString(), crawled_date: today, deep: false, post_count: posts.length,
        source: '登录态 xq-cdp(DOM作者主页逐屏滚动,无时间线API)', stop_reason: stop,
        coverage: result.reachedOld ? 'reached-day-boundary' : 'unverified',
      };
      fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
      const truncated = posts.filter(needsFull).length;
      console.log(JSON.stringify({ uid, file, mode: 'dom', stop, rendered: result.total, today: fresh.length, merged: posts.length, truncated }));
      if (!result.reachedOld) process.exitCode = 1;
      await pause(3500, 6500);
    }
  } finally {
    ws.close();
  }
})().catch(error => {
  recordBlock('xueqiu', error.message);
  console.error('ERR: ' + error.message);
  process.exitCode = 1;
});
