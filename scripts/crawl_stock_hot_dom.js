#!/usr/bin/env node
// 个股讨论区 DOM 观察：打开股票页、点击讨论、逐屏滚动读取页面内容。
// 不调用个股搜索或评论接口。输出是页面观察样本，不宣称平台全天零遗漏。
const fs = require('fs');
const path = require('path');
const { assertReady, recordBlock, throwIfException } = require('./access_cooldown');

const CDP = process.env.XQ_CDP || 'http://127.0.0.1:9222';
const ROOT = path.resolve(__dirname, '..');
const MIN_LIKE = Number(process.env.MIN_LIKE || 10);
const targets = process.argv.slice(2).map(value => {
  const [ticker, name] = value.split(':');
  return { ticker, name: name || ticker };
}).filter(value => /^[A-Z]{2}\d{6}$/.test(value.ticker));
if (!targets.length) {
  console.error('用法: node scripts/crawl_stock_hot_dom.js SH601872:招商轮船 SZ000933:神火股份');
  process.exit(1);
}
const now = new Date();
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const hhmm = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(now).replace(':', '-');
const dayStart = Date.parse(`${today}T00:00:00+08:00`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pause = (min, max) => sleep(min + Math.floor(Math.random() * (max - min + 1)));

(async () => {
  assertReady('xueqiu');
  const pages = await (await fetch(`${CDP}/json/list`)).json();
  const page = pages.find(value => value.type === 'page');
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
    for (const { ticker, name } of targets) {
      await send('Page.navigate', { url: `https://xueqiu.com/S/${ticker}` });
      await pause(6000, 9000);
      const expression = `(async () => {
        const DAY_START = ${dayStart};
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const blocked = () => /访问提示|请求异常已被安全策略拦截|滑动验证|安全验证/.test((document.title || '') + '\\n' + (document.body && document.body.innerText || '').slice(0, 2500));
        if (blocked()) return { blocked: true, title: document.title || '' };

        const discussion = [...document.querySelectorAll('a,button')].find(node => /^(讨论|社区)$/.test((node.innerText || '').trim()));
        if (discussion) { discussion.click(); await sleep(2500 + Math.floor(Math.random() * 1800)); }
        if (blocked()) return { blocked: true, title: document.title || '' };

        const parseTime = (text, attrs) => {
          for (const value of [...attrs, text].filter(Boolean).map(String)) {
            let m;
            if ((m = value.match(/(20\\d{2})[-\\/]([01]?\\d)[-\\/]([0-3]?\\d)[ T]([0-2]?\\d):([0-5]\\d)(?::([0-5]\\d))?/))) {
              return Date.parse(m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0') +
                'T' + String(m[4]).padStart(2, '0') + ':' + m[5] + ':' + String(m[6] || '00').padStart(2, '0') + '+08:00');
            }
            if ((m = value.match(/(\\d+)\\s*秒前/))) return Date.now() - Number(m[1]) * 1000;
            if ((m = value.match(/(\\d+)\\s*分钟前/))) return Date.now() - Number(m[1]) * 60000;
            if ((m = value.match(/(\\d+)\\s*小时前/))) return Date.now() - Number(m[1]) * 3600000;
            if (/昨天/.test(value)) return DAY_START - 3600000;
            if (/前天/.test(value)) return DAY_START - 90000000;
          }
          return null;
        };
        const expand = async () => {
          for (const control of [...document.querySelectorAll('article.timeline__item a, article.timeline__item button')]) {
            if (/^(展开|查看)?全文$/.test((control.innerText || '').trim())) {
              control.click(); await sleep(400 + Math.floor(Math.random() * 600));
            }
          }
        };
        const collect = () => {
          const out = [];
          for (const article of document.querySelectorAll('article.timeline__item')) {
            const links = [...article.querySelectorAll('a')];
            const post = links.find(node => /^\\/\\d+\\/\\d+$/.test(node.getAttribute('href') || ''));
            if (!post) continue;
            const href = post.getAttribute('href');
            const [uid, sid] = href.split('/').filter(Boolean);
            const time = links.find(node => /秒前|分钟前|小时前|昨天|前天|20\\d{2}[-/]/.test((node.innerText || '') + ' ' + (node.title || '')));
            const attrs = [];
            for (const node of [time, post]) if (node) for (const key of ['title', 'datetime', 'data-time', 'data-created-at']) attrs.push(node.getAttribute(key));
            const created = parseTime((time && time.innerText || '').trim(), attrs);
            const controls = [...article.querySelectorAll('a.timeline__item__control')].filter(node => !/item__min/.test(node.className));
            const number = node => Number((((node && node.innerText) || '').match(/\\d+/) || [0])[0]);
            const text = ((article.querySelector('.timeline__item__content') || article).innerText || '').replace(/\\s+/g, ' ').trim();
            const author = (article.querySelector('.user-name,.timeline__item__name')?.innerText || '').trim();
            out.push({ id: sid, created_at: created ? new Date(created).toISOString() : null, created_ms: created,
              user: author, user_id: uid, like: number(controls[2]), comment: number(controls[1]), retweet: number(controls[0]),
              text, text_truncated: /展开全文|\\.\\.\\.$|…$/.test(text), link: 'https://xueqiu.com/' + uid + '/' + sid });
          }
          return out;
        };

        window.scrollTo(0, 0); await sleep(1000); await expand();
        let rows = collect(), stable = 0, reachedOld = rows.some(row => row.created_ms && row.created_ms < DAY_START);
        for (let round = 0; round < 45 && !reachedOld; round++) {
          window.scrollBy({ top: Math.max(500, Math.floor(innerHeight * (0.7 + Math.random() * 0.25))), behavior: 'smooth' });
          await sleep(2200 + Math.floor(Math.random() * 2200));
          if (blocked()) return { blocked: true, title: document.title || '' };
          await expand();
          const next = collect();
          stable = next.length === rows.length ? stable + 1 : 0;
          rows = next;
          reachedOld = rows.some(row => row.created_ms && row.created_ms < DAY_START);
          if (stable >= 5) break;
        }
        const todayRows = rows.filter(row => row.created_ms >= DAY_START && row.created_ms < DAY_START + 86400000);
        return { ok: true, reachedOld, total: rows.length, today: todayRows };
      })()`;
      const evaluated = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      throwIfException(evaluated);
      const result = evaluated?.result?.value;
      if (result?.blocked) throw new Error('CRAWL_ACCESS ' + JSON.stringify({ status: 200, kind: 'waf', retryAfter: null, observedAt: Date.now(), pageTitle: result.title || null }));
      if (!result?.ok || !result.total) throw new Error(`[${ticker}] DOM没有读到讨论，未写空文件`);
      const posts = (result.today || []).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const hot = posts.filter(post => post.like > MIN_LIKE).sort((a, b) => b.like - a.like);
      const stop = result.reachedOld ? 'reached-yesterday' : 'dom-stable';
      const dir = path.join(ROOT, 'data', 'stock_hot');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${ticker}_${today}_${hhmm}.json`);
      fs.writeFileSync(file, JSON.stringify({
        ticker, name, date: today, source: '雪球股票页DOM逐屏观察（无个股搜索/评论API）', stop_reason: stop,
        coverage: result.reachedOld ? 'reached-day-boundary' : 'unverified', today_total: posts.length, posts,
        hot_count: hot.length, min_like: MIN_LIKE,
        note: `页面观察样本；hot=本轮可见帖子中点赞>${MIN_LIKE}。未逐帖打开评论，replies_hot为空；不保证平台零遗漏。`,
        hot: hot.map(post => ({ ...post, date: new Date(post.created_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }), replies_scanned: null, replies_total: null, replies_stop: 'not-requested-dom-mode', replies_hot: [] })),
      }, null, 2));
      console.log(JSON.stringify({ ticker, file, mode: 'dom', stop, rendered: result.total, today_total: posts.length, hot: hot.length }));
      if (!result.reachedOld) process.exitCode = 1;
      await pause(4000, 7000);
    }
  } finally { ws.close(); }
})().catch(error => {
  recordBlock('xueqiu', error.message);
  console.error('ERR: ' + error.message);
  process.exitCode = 1;
});
