#!/usr/bin/env node
// 个股讨论区「今天」抓取（登录态 CDP）—— 全量 + 高赞(>10) 两份口径
// 用法: node scripts/crawl_stock_hot.js SH601872:招商轮船 SZ000933:神火股份 [...]
// 前置: xq-browser start（已登录）
// 输出: data/stock_hot/<TICKER>_<YYYY-MM-DD>_<HH-MM>.json
// 接口: /query/v1/symbol/search/status.json?symbol=<TICKER>&source=user&sort=time&page=N&count=20
const fs = require("fs");
const path = require("path");
const { browserPace } = require('./request_pace');
const { assertReady, recordBlock, browserAccess, throwIfException } = require('./access_cooldown');
const CDP = process.env.XQ_CDP || "http://127.0.0.1:9222";
const ROOT = path.resolve(__dirname, "..");
const MIN_LIKE = Number(process.env.MIN_LIKE || 10);
const now = new Date();
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
const hhmm = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }).format(now).replace(":", "-");
const DAY_START = Date.parse(`${today}T00:00:00+08:00`);


// 高赞贴的回复串：只留点赞 > MIN_LIKE 的（含楼中楼 child_comments）
// 接口 /statuses/v3/comments.json 每页最多给 10 条，用 max_id 往前翻
const REPLIES_MAX_PAGES = Math.max(1, Number(process.env.REPLIES_MAX_PAGES || 5));
const ONLY_POST = (process.argv.find((a) => a.startsWith("--only-post=")) || "").split("=")[1] || "";

const targets = process.argv.slice(2).filter((a) => !a.startsWith("--")).map((a) => {
  const [ticker, name] = a.split(":");
  return { ticker, name: name || ticker };
}).filter((t) => /^[A-Z]{2}\d{6}$/.test(t.ticker));
if (!targets.length && !ONLY_POST) { console.log("用法: node scripts/crawl_stock_hot.js SH601872:招商轮船 SZ000933:神火股份 [--only-post=<帖子URL>]"); process.exit(1); }


async function fetchReplies(send, postId, maxPages) {
  const expression = `(async () => {
    ${browserPace}
    ${browserAccess}
        // 真实浏览器会发的请求头；页面内 fetch 自动带 Cookie/Referer
        const HDR = {
          "x-requested-with": "XMLHttpRequest",
          "accept": "application/json, text/plain, */*",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        };
    const MIN_LIKE = ${MIN_LIKE};
    const out = new Map();
    const clean = (s) => { const d = document.createElement('div'); d.innerHTML = String(s || ''); return (d.textContent || '').replace(/\\s+/g, ' ').trim(); };
    const push = (c, parent) => {
      if (!c || c.id == null) return;
      const k = String(c.id);
      if (out.has(k)) return;
      out.set(k, {
        id: k,
        like: c.like_count || 0,
        reply_count: c.reply_count || 0,
        user: (c.user && c.user.screen_name) || c.reply_screenName || '',
        user_id: c.user_id || '',
        created_at: c.created_at ? new Date(c.created_at).toISOString() : '',
        text: clean(c.text || c.description || ''),
        is_child: !!parent,
        reply_to: parent || '',
      });
    };
    let max = '-1', pages = 0, stop = 'max-pages', total = null;
    for (let p = 1; p <= ${maxPages}; p++) {
      // type=4 = 最热（服务端按点赞降序，实测 size=20 真的给 20 条）
      const u = '/statuses/v3/comments.json?id=' + ${JSON.stringify(String(postId))} + '&type=4&size=20&max_id=' + max;
      let j = null;
      for (let t = 0; t < 3; t++) {
        await requestPace();
        const r = await fetch(u, { headers: HDR, credentials: 'include' });
        const txt = await r.text();
        checkAccess(r, txt);
        if (txt.trim().startsWith('{')) { try { j = JSON.parse(txt); break; } catch (e) {} }
        await new Promise((s) => setTimeout(s, [4000, 9000, 18000][t] || 18000));
      }
      if (!j) { stop = 'blocked'; break; }
      pages++;
      if (j.comment_tl_count != null) total = j.comment_tl_count;
      const list = j.comments || [];
      let lowestLike = Infinity, maxChildLike = 0;
      for (const c of list) {
        push(c, '');
        lowestLike = Math.min(lowestLike, c.like_count || 0);
        for (const ch of (c.child_comments || [])) {
          push(ch, (c.user && c.user.screen_name) || '');
          maxChildLike = Math.max(maxChildLike, ch.like_count || 0);
        }
      }
      if (!list.length) { stop = 'empty'; break; }
      // 已经按赞降序，这页最低都不到阈值了，后面只会更低 → 提前收工
      if (lowestLike <= MIN_LIKE && maxChildLike <= MIN_LIKE) { stop = 'below-threshold'; break; }
      if (j.next_max_id == null || String(j.next_max_id) === '-1') { stop = 'end'; break; }
      max = String(j.next_max_id);
    }
    return { ok: true, stop, pages, total, comments: out.size, list: [...out.values()] };
  })()`;
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  throwIfException(res);
  const v = res && res.result ? res.result.value : null;
  if (!v || !v.ok) throw new Error("取回复失败: " + JSON.stringify(res).slice(0, 160));
  return v;
}

(async () => {
  assertReady('xueqiu');
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("没有页面，先 xq-browser start");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  const send = (m, p) => new Promise((r) => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); } };
  await new Promise((r) => (ws.onopen = r));
  try {
    // 页签可能停在别的域（比如查完微博登录态），相对路径 fetch 会打到错误域 → 必然 0 条
    const host = await send("Runtime.evaluate", { expression: "location.host", returnByValue: true });
    if (!host || !host.result || !String(host.result.value).includes("xueqiu")) {
      await send("Page.enable");
      await send("Page.navigate", { url: "https://xueqiu.com/" });
      await new Promise((r) => setTimeout(r, 3000));
      console.log("[nav] 页签不在雪球域，已跳回 https://xueqiu.com/");
    }

    // --only-post=<帖子URL>：只测这一条帖子的回复串，不动任何文件
    if (ONLY_POST) {
      const pid = ONLY_POST.split("/").filter(Boolean).pop();
      const r = await fetchReplies(send, pid, REPLIES_MAX_PAGES);
      const hotR = r.list.filter((x) => x.like > MIN_LIKE).sort((a, b) => b.like - a.like);
      console.log(JSON.stringify({ post: ONLY_POST, post_id: pid, stop: r.stop, pages: r.pages, comments_scanned: r.comments, total: r.total, hot_replies: hotR.length }, null, 2));
      for (const x of hotR) console.log(`  ${x.like}赞 ${x.user}${x.is_child ? "（楼中楼 回 " + x.reply_to + "）" : ""}: ${x.text.slice(0, 100)}`);
      return;
    }

    for (const { ticker, name } of targets) {
      const expression = `(async () => {
        ${browserPace}
        ${browserAccess}
        // 真实浏览器会发的请求头；页面内 fetch 自动带 Cookie/Referer
        const HDR = {
          "x-requested-with": "XMLHttpRequest",
          "accept": "application/json, text/plain, */*",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        };
        const DAY_START = ${DAY_START};
        const strip = (s) => { const d = document.createElement('div'); d.innerHTML = String(s || ''); return (d.textContent || '').replace(/\\s+/g, ' ').trim(); };
        const all = new Map();
        const pageStats = [];
        let stop = 'max-pages';
        for (let p = 1; p <= 60; p++) {
          const u = '/query/v1/symbol/search/status.json?comment=0&symbol=${ticker}&hl=0&source=user&sort=time&q=&type=11&page=' + p + '&count=20';
          let j = null;
          for (let t = 0; t < 4; t++) {
            await requestPace();
            const r = await fetch(u, { headers: HDR, credentials: 'include' });
            const txt = await r.text();
            checkAccess(r, txt);
            if (txt.trim().startsWith('{')) { try { j = JSON.parse(txt); break; } catch (e) {} }
            await new Promise((s) => setTimeout(s, [5000, 12000, 25000][t] || 25000));
          }
          if (!j) { stop = 'blocked'; break; }
          const arr = j.list || [];
          pageStats.push({ page: p, count: arr.length });
          if (!arr.length) { stop = 'empty'; break; }
          const before = all.size;
          let minMs = Infinity;
          for (const s of arr) {
            if (s.created_at < minMs) minMs = s.created_at;
            if (!all.has(String(s.id))) all.set(String(s.id), {
              id: String(s.id),
              created_at: new Date(s.created_at).toISOString(),
              user: (s.user && s.user.screen_name) || '',
              user_id: s.user_id,
              like: s.like_count || 0,
              comment: s.reply_count || 0,
              retweet: s.retweet_count || 0,
              text: strip(s.text || s.description || ''),
              text_truncated: !!s.truncated,
              link: 'https://xueqiu.com/' + s.user_id + '/' + s.id,
            });
          }
          if (minMs < DAY_START) { stop = 'reached-yesterday'; break; }
          // 搜索接口可能过滤部分结果，短页不代表末页，必须继续翻。
          if (all.size === before) { stop = 'no-progress'; break; }
        }
        const todays = [...all.values()].filter((x) => new Date(x.created_at).getTime() >= DAY_START)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return { ok: true, stop, fetched: all.size, page_stats: pageStats, today: todays };
      })()`;
      const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      throwIfException(res);
      const v = res && res.result ? res.result.value : null;
      if (!v || !v.ok) throw new Error(`[${ticker}] failed: ` + JSON.stringify(res).slice(0, 600));

      const hot = v.today.filter((p) => p.like > MIN_LIKE).sort((a, b) => b.like - a.like);

      // 每条高赞帖：抓回复串，只留点赞 > MIN_LIKE 的（含楼中楼）
      if (process.env.SKIP_REPLIES !== "1") {
        for (const p of hot) {
          const pid = String(p.link).split("/").filter(Boolean).pop();
          try {
            const r = await fetchReplies(send, pid, REPLIES_MAX_PAGES);
            p.replies_scanned = r.comments;
            p.replies_total = r.total;
            p.replies_stop = r.stop;
            p.replies_hot = r.list.filter((x) => x.like > MIN_LIKE).sort((a, b) => b.like - a.like);
          } catch (e) {
            // Do not swallow a blocked reply request and continue to the next post.
            throw e;
          }
        }
      }

      const dir = path.join(ROOT, "data", "stock_hot");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${ticker}_${today}_${hhmm}.json`);
      const rec = {
        ticker,
        name,
        date: today,
        source: "xueqiu讨论区(登录态xq-cdp,API翻页,全量抓至出现昨天)",
        stop_reason: v.stop,
        coverage: v.stop === 'reached-yesterday' ? 'reached-day-boundary' : 'unverified',
        page_stats: v.page_stats,
        today_total: v.today.length,
        posts: v.today,
        hot_count: hot.length,
        min_like: MIN_LIKE,
        note: `口径: today_total=当天讨论全量, hot=当天点赞>${MIN_LIKE} 的子集`,
        hot: hot.map((p) => ({
          like: p.like,
          comment: p.comment,
          user: p.user,
          created_at: p.created_at,
          date: new Date(p.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
          text: p.text,
          text_truncated: p.text_truncated,
          link: p.link,
          replies_scanned: p.replies_scanned ?? null,
          replies_total: p.replies_total ?? null,
          replies_stop: p.replies_stop ?? null,
          replies_hot: p.replies_hot || [],
        })),
      };
      fs.writeFileSync(file, JSON.stringify(rec, null, 2), "utf8");
      const trunc = hot.filter((x) => /…$|\.\.\.$/.test(String(x.text).trim())).length;
      const replyCount = hot.reduce((a, p) => a + (p.replies_hot ? p.replies_hot.length : 0), 0);
      console.log(JSON.stringify({ ticker, file, stop: v.stop, fetched: v.fetched, today_total: v.today.length, hot: hot.length, truncated: trunc, hot_replies: replyCount }));
      if (trunc > 0) console.error(`⚠️ ${ticker}: ${trunc} 条高赞正文被列表接口截断（~150字摘要），收尾必须跑 fill_full_text.js`);
    }
  } finally { ws.close(); }
})().catch((e) => { recordBlock('xueqiu', e.message); console.error("ERR: " + e.message); process.exitCode = 1; });
