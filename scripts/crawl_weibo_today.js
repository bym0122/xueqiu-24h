#!/usr/bin/env node
// 微博「今天」抓取（登录态 CDP，since_id 翻页）
// 用法: node scripts/crawl_weibo_today.js 3962719063 4044309290 [--max-pages=10]
// 前置: xq-browser start，且已登录 m.weibo.cn（cookie 里有 SUBP）
//   登录过期时: xq-cdp nav https://passport.weibo.cn/signin/login → 验证码登录
// 输出: data/weibo/<uid>/<YYYY-MM-DD>.json（window:"today"，按 id 去重合并）
// 说明: 匿名接口每页只给 10 条且第 2 页 ok:-100；登录后 since_id 可翻到底（昨天实测 40 页 397 条）

const fs = require("fs");
const path = require("path");
const { mergePost } = require('./crawl_integrity');
const { browserPace } = require('./request_pace');
const { collectWeiboReplies, mergeWeiboReplies } = require('./weibo_replies');
const { assertReady, recordBlock, browserAccess, throwIfException } = require('./access_cooldown');
const CDP = process.env.XQ_CDP || "http://127.0.0.1:9222";
const ROOT = path.resolve(__dirname, "..");
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const DAY_START = Date.parse(`${today}T00:00:00+08:00`);
const args = process.argv.slice(2);
const MAX_PAGES = Number((args.find((a) => a.startsWith("--max-pages=")) || "").split("=")[1] || 100);
const uids = args.filter((a) => /^\d+$/.test(a));
const REPLIES_BUDGET = 40;
if (!uids.length) { console.log("用法: node scripts/crawl_weibo_today.js <uid> [uid...] [--max-pages=10]"); process.exit(1); }

(async () => {
  assertReady('weibo');
  const list = await (await fetch(`${CDP}/json/list`, { signal: AbortSignal.timeout(10000) })).json();
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("没有页面，先 xq-browser start");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  // Commands are serial. Reset the idle deadline only on our own request progress,
  // so long timelines keep working but a frozen renderer cannot hold the job.
  let id = 0, pending, timer, stage = 'connect';
  const fail = reason => pending?.reject(new Error(`CDP ${stage}: ${reason}`));
  const arm = ms => {
    clearTimeout(timer);
    timer = setTimeout(() => fail('timeout'), ms);
  };
  const wait = (label, start) => new Promise((resolve, reject) => {
    stage = label;
    pending = { resolve, reject };
    arm(label === 'connect' ? 10000 : 45000);
    start();
  }).finally(() => { clearTimeout(timer); pending = null; });
  const send = (method, params = {}, label = method) => wait(label, () => {
    if (ws.readyState !== WebSocket.OPEN) return fail('not connected');
    ws.send(JSON.stringify({ id: ++id, method, params }));
  });
  ws.onerror = () => fail('socket error');
  ws.onclose = () => fail('disconnected');
  ws.onmessage = e => {
    if (!pending) return;
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.bindingCalled' && m.params.name === '__weiboCrawlProgress') {
      arm(45000);
    } else if (m.id === id) {
      if (m.error) fail(m.error.message);
      else pending.resolve(m.result);
    }
  };
  try {
    await wait('connect', () => { ws.onopen = () => pending?.resolve(); });
    // 先切到微博域名（cookie 分域，停在雪球页看不到 SUBP），再确认登录态
    await send("Page.enable");
    await send("Page.navigate", { url: "https://m.weibo.cn/" });
    await new Promise((r) => setTimeout(r, 3500));
    const ck = await send("Runtime.evaluate", { expression: `document.cookie.includes('SUBP=')`, returnByValue: true });
    if (!ck.result || !ck.result.value) {
      console.error("⚠️ 当前页面没有 SUBP cookie（未登录 m.weibo.cn）。先登录再跑。");
      process.exit(2);
    }

    await send('Runtime.addBinding', { name: '__weiboCrawlProgress' });
    let repliesRemaining = REPLIES_BUDGET;
    for (const uid of uids) {
      const expression = `(async () => {
        ${browserPace}
        ${browserAccess}
        const DAY_START = ${DAY_START};
        const MAX_PAGES = ${MAX_PAGES};
        const hdr = { 'x-requested-with': 'XMLHttpRequest', 'referer': 'https://m.weibo.cn/' };
        const clean = (s) => String(s || '')
          .replace(/<br\\s*\\/?>/gi, '\\n').replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
          .trim();
        const toIso = (s) => {
          if (s == null) return null;
          const t = Date.parse(String(s).replace(' +0800', ' +08:00'));
          return Number.isNaN(t) ? null : new Date(t).toISOString();
        };
        const all = new Map();
        let since = null, pages = 0, stop = 'max-pages', err = null;
        for (let i = 0; i < MAX_PAGES; i++) {
          const url = 'https://m.weibo.cn/api/container/getIndex?type=uid&value=${uid}' +
            '&containerid=107603${uid}' + (since ? '&since_id=' + encodeURIComponent(since) : '');
          let j = null;
          for (let t = 0; t < 3; t++) {
            try {
              globalThis.__weiboCrawlProgress?.('timeline');
              await requestPace();
              const r = await fetch(url, { headers: hdr, credentials: 'include', signal: AbortSignal.timeout(15000) });
              const raw = await r.text();
              checkAccess(r, raw);
              if ([401, 418, 432].includes(r.status)) throw new Error('WEIBO_STOP HTTP ' + r.status);
              if (r.status >= 400) throw new Error('HTTP ' + r.status);
              j = JSON.parse(raw);
              if (j?.ok === -100 || !j?.ok && /请先登录|请登录|频繁|访问受限/.test(j?.msg || '')) throw new Error('WEIBO_STOP API restricted');
              if (j?.ok === 1 && Array.isArray(j.data?.cards)) { err = null; break; }
              err = 'api:' + (j?.code ?? j?.ok ?? 'null');
            } catch (e) {
              if (/CRAWL_ACCESS |WEIBO_STOP /.test(String(e))) throw e;
              err = e.name === 'SyntaxError' ? 'invalid-json' : e.name === 'TimeoutError' ? 'request-timeout' : e.message;
            }
            if (t < 2) await new Promise((s) => setTimeout(s, [4000, 10000][t]));
          }
          if (err) { stop = 'page-' + (pages + 1) + ':' + err; break; }
          const info = (j.data && j.data.cardlistInfo) || {};
          const cards = (j.data && j.data.cards) || [];
          let minMs = Infinity, added = 0;
          for (const c of cards) {
            for (const it of (c.card_group || [c])) {
              const m = it.mblog || it;
              if (!m || m.id == null) continue;
              const ms = Date.parse(String(m.created_at || '').replace(' +0800', ' +08:00'));
              if (!Number.isNaN(ms) && ms < minMs) minMs = ms;
              if (!all.has(String(m.id))) {
                const rt = m.retweeted_status || null;
                all.set(String(m.id), {
                  id: String(m.id),
                  created_at: toIso(m.created_at),
                  kind: rt ? 'retweet' : (m.isLongText ? 'long' : 'status'),
                  url: 'https://weibo.com/${uid}/' + (m.bid || m.id),
                  text: clean(m.raw_text || m.text || ''),
                  text_truncated: !!m.isLongText,
                  retweeted_status_id: rt ? String(rt.id) : null,
                  retweet_from: rt && rt.user ? rt.user.screen_name : null,
                  retweeted_status: rt ? {
                    id: String(rt.id),
                    author: rt.user && rt.user.screen_name || null,
                    author_id: rt.user && rt.user.id != null ? String(rt.user.id) : null,
                    created_at: toIso(rt.created_at),
                    url: 'https://weibo.com/' + ((rt.user && rt.user.id) || '') + '/' + (rt.bid || rt.id),
                    text: clean(rt.raw_text || rt.text || ''),
                    text_truncated: !!rt.isLongText,
                    pics: (rt.pics || []).map((p) => (p.large && p.large.url) || p.url).filter(Boolean),
                  } : null,
                  source: String(m.source || '').replace(/<[^>]+>/g, '').trim(),
                  reposts: m.reposts_count ?? null,
                  comments: m.comments_count ?? null,
                  attitudes: m.attitudes_count ?? null,
                  pics: (m.pics || []).map((p) => (p.large && p.large.url) || p.url).filter(Boolean),
                });
                added++;
              }
            }
          }
          pages++;
          if (minMs < DAY_START) { stop = 'reached-yesterday'; break; }
          const next = info.since_id ? String(info.since_id) : null;
          if (!next || cards.length === 0) { stop = 'no-next'; break; }
          if (added === 0 && pages > 1) { stop = 'no-fresh'; break; }
          since = next;
        }
        const items = [...all.values()].filter((p) => p.created_at && new Date(p.created_at).getTime() >= DAY_START)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        ${collectWeiboReplies.toString()}
        const replies = stop === 'reached-yesterday' ? await collectWeiboReplies(items, async url => {
          globalThis.__weiboCrawlProgress?.('comments');
          await requestPace();
          const r = await fetch(url, { headers: hdr, credentials: 'include', signal: AbortSignal.timeout(12000) });
          const raw = await r.text();
          checkAccess(r, raw);
          if ([401, 418, 432].includes(r.status)) throw new Error('WEIBO_STOP HTTP ' + r.status);
          const j = JSON.parse(raw);
          if (j?.ok === -100 || !j?.ok && /请先登录|请登录|频繁|访问受限/.test(j?.msg || '')) throw new Error('WEIBO_STOP API restricted');
          return j;
        }, html => {
          const element = document.createElement('template');
          element.innerHTML = String(html ?? '').replace(/<br\\s*\\/?>/gi, '\\n');
          for (const img of element.content.querySelectorAll('img[alt]')) img.replaceWith(img.alt);
          return element.content.textContent.trim();
        }, toIso, { budget: ${repliesRemaining} }) : null;
        for (const item of items) Object.assign(item, replies?.results[item.id] || { replies_stop: 'timeline-incomplete' });
        return { ok: true, pages, stop, err, fetched: all.size, today: items, replies_requests: replies?.requests || 0, replies_halted: replies?.halted || null };
      })()`;
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, `uid=${uid}`);
      throwIfException(res);
      const v = res && res.result ? res.result.value : null;
      if (!v || !v.ok) throw new Error(`[${uid}] failed: ` + JSON.stringify(res).slice(0, 600));
      repliesRemaining -= v.replies_requests;

      const dir = path.join(ROOT, "data", "weibo", uid);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${today}.json`);
      const stamp = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
      let rec = {
        user_id: uid,
        profile_url: `https://weibo.com/u/${uid}`,
        window: "today",
        source: "local-chromium-logged-in-paged",
        crawled_at_beijing: stamp,
        crawled_date: today,
        harvested: v.fetched,
        in24h: v.today.length,
        login_wall: false, // 网络失败或空页不是登录失效的证据
        post_count: v.today.length,
        posts: v.today,
        pages: v.pages,
        stop_reason: v.stop,
        coverage: v.stop === 'reached-yesterday' ? 'reached-day-boundary' : 'unverified',
        replies_policy: { min_like_exclusive: 10, pages_per_post: 3, child_threads_per_post: 3, request_budget_per_run: REPLIES_BUDGET },
        replies_requests: v.replies_requests,
      };
      if (fs.existsSync(file)) {
        try {
          const prev = JSON.parse(fs.readFileSync(file, "utf8"));
          const byId = new Map((prev.posts || []).map((p) => [p.id, p]));
          for (const p of v.today) {
            const old = byId.get(p.id);
            const merged = mergePost(old, p);
            if (old?.replies_hot || p.replies_hot) merged.replies_hot = mergeWeiboReplies(old?.replies_hot, p.replies_hot);
            byId.set(p.id, merged);
          }
          rec.posts = [...byId.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          rec.post_count = rec.posts.length;
        } catch (e) { throw new Error(`[${uid}] 保留旧文件，合并失败: ${e.message}`); }
      }
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      if (v.stop !== 'reached-yesterday') process.exitCode = 1;
      console.log(JSON.stringify({ uid, file, pages: v.pages, stop: v.stop, fetched: v.fetched, today: v.today.length, merged: rec.post_count,
        replies: rec.posts.reduce((n, p) => n + (p.replies_hot?.length || 0), 0), replies_requests: v.replies_requests }));
      if (v.replies_halted) {
        recordBlock('weibo', v.replies_halted);
        console.warn(`[weibo] 评论抓取中止：${v.replies_halted}`);
        process.exitCode = 2;
        break;
      }
    }
  } finally { ws.close(); }
})().catch(e => {
  recordBlock('weibo', e.message);
  console.error('ERR: ' + e.message);
  process.exitCode = /CRAWL_ACCESS |WEIBO_STOP |cooling down/.test(e.message) ? 2 : 1;
});
