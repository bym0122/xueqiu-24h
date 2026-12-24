#!/usr/bin/env node
// 雪球作者主页「今天」帖子抓取（登录态 CDP）
// 用法: node scripts/crawl_xueqiu_author.js 9493911686 [1910783512 ...]
// 前置: xq-browser start（已登录）
// 输出: data/xueqiu/<uid>/<YYYY-MM-DD>.json（按 id 去重合并，只留当天北京日期）
const fs = require("fs");
const path = require("path");
const { mergePost, needsFull } = require('./crawl_integrity');
const { browserPace } = require('./request_pace');
const { assertReady, recordBlock, browserAccess, throwIfException } = require('./access_cooldown');
const CDP = process.env.XQ_CDP || "http://127.0.0.1:9222";
const ROOT = path.resolve(__dirname, "..");
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const DAY_START = Date.parse(`${today}T00:00:00+08:00`);
const uids = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
if (!uids.length) { console.log("用法: node scripts/crawl_xueqiu_author.js <uid> [uid...]"); process.exit(1); }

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
    // 先看当前页面本身是否已是雪球拦截页。此前脚本直接继续请求接口，
    // 接口只返回业务错误 JSON，导致真正的 WAF 没有被写入冷却文件。
    const accessPage = await send("Runtime.evaluate", {
      expression: `(() => {
        const title = document.title || '';
        const text = (document.body && document.body.innerText || '').slice(0, 2000);
        return { title, text };
      })()`,
      returnByValue: true,
    });
    const pageState = accessPage && accessPage.result ? accessPage.result.value : null;
    if (pageState && /访问提示|请求异常已被安全策略拦截|滑动验证|安全验证/.test(`${pageState.title || ''}\n${pageState.text || ''}`)) {
      throw new Error('CRAWL_ACCESS ' + JSON.stringify({
        status: 200, kind: 'waf', retryAfter: null, observedAt: Date.now(),
        pageTitle: pageState.title || null,
      }));
    }
    for (const uid of uids) {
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
        const toIso = (v) => {
          if (v == null) return null;
          const ms = typeof v === 'number' ? v : Date.parse(String(v));
          return Number.isNaN(ms) ? null : new Date(ms).toISOString();
        };
        const all = new Map();
        let stop = 'max-pages';
        for (let p = 1; p <= 40; p++) {
          const u = '/v4/statuses/user_timeline.json?user_id=${uid}&page=' + p + '&count=20';
          let j = null;
          for (let t = 0; t < 4; t++) {
            await requestPace();
            const r = await fetch(u, { headers: HDR, credentials: 'include' });
            const txt = await r.text();
            checkAccess(r, txt);
            if (txt.trim().startsWith('{')) { try { j = JSON.parse(txt); break; } catch (e) {} }
            await new Promise((s) => setTimeout(s, [5000, 12000, 25000][t] || 25000));
          }
          if (!j || j.error_code || j.error_description || !Array.isArray(j.statuses)) { stop = 'blocked'; break; }
          const arr = j.statuses || [];
          if (!arr.length) { stop = 'empty'; break; }
          const before = all.size;
          // 置顶帖会被放在第一页最前面，created_at 可能是很久以前；若用「本页最小时间」
          // 判断是否翻到昨天，会被置顶帖骗停、漏掉本页后面今天的帖子（2026-12-24 踩过）。
          // 改为：本页只要还有今天的帖子就继续翻，整页都没有今天的帖子才算到达边界。
          let todayInPage = 0;
          for (const s of arr) {
            if (Number(s.created_at) >= DAY_START) todayInPage++;
            if (!all.has(String(s.id))) {
              const rt = s.retweeted_status || null;
              const rtPics = rt ? (Array.isArray(rt.pics) ? rt.pics.map((p) => (p && p.url) || p).filter(Boolean) : String(rt.pic || '').split(',').map((x) => x.trim()).filter(Boolean)) : [];
              all.set(String(s.id), {
                id: String(s.id),
                created_at: toIso(s.created_at),
                kind: s.retweet_status_id || rt ? 'retweet' : (s.longTextForIOS ? 'long' : 'status'),
                url: 'https://xueqiu.com/' + (s.user_id || '${uid}') + '/' + s.id,
                text: strip(s.text || s.description || ''),
                text_truncated: !!s.truncated,
                likes: s.like_count || 0,
                comments: s.reply_count || 0,
                retweets: s.retweet_count || 0,
                symbol: (s.topic_symbol || '') || null,
                retweet_from: rt && rt.user ? rt.user.screen_name : null,
                retweeted_status: rt ? {
                  id: String(rt.id),
                  author: rt.user && rt.user.screen_name || null,
                  author_id: rt.user && rt.user.id != null ? String(rt.user.id) : (rt.user_id != null ? String(rt.user_id) : null),
                  created_at: toIso(rt.created_at),
                  url: 'https://xueqiu.com/' + (rt.user_id || (rt.user && rt.user.id) || '') + '/' + rt.id,
                  text: strip(rt.text || rt.description || ''),
                  text_truncated: !!rt.truncated,
                  pics: rtPics,
                } : null,
              });
            }
          }
          if (todayInPage === 0) { stop = 'reached-yesterday'; break; }
          // A filtered/short page is NOT an end marker.
          if (all.size === before) { stop = 'no-progress'; break; }
        }
        const todays = [...all.values()].filter((x) => { const ms = Date.parse(x.created_at); return ms >= DAY_START && ms < DAY_START + 86400000; });
        return { ok: true, stop, fetched: all.size, today: todays };
      })()`;
      const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      throwIfException(res);
      const v = res && res.result ? res.result.value : null;
      if (!v || !v.ok) throw new Error(`[${uid}] failed: ` + JSON.stringify(res).slice(0, 600));

      const dir = path.join(ROOT, "data", "xueqiu", uid);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${today}.json`);
      let rec = {
        user_id: uid,
        profile_url: `https://xueqiu.com/u/${uid}`,
        window: "today",
        posts: v.today,
        crawled_at_beijing: new Date().toISOString(),
        crawled_date: today,
        deep: false,
        post_count: v.today.length,
        source: "登录态 xq-cdp(API /v4/statuses/user_timeline.json,按今天北京日期筛)",
        stop_reason: v.stop,
        coverage: v.stop === 'reached-yesterday' ? 'reached-day-boundary' : 'unverified',
      };
      if (fs.existsSync(file)) {
        try {
          const prev = JSON.parse(fs.readFileSync(file, "utf8"));
          const byId = new Map((prev.posts || []).map((p) => [p.id, p]));
          for (const p of v.today) byId.set(p.id, mergePost(byId.get(p.id), p));
          rec.posts = [...byId.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          rec.post_count = rec.posts.length;
        } catch (e) { console.error("[warn] 合并失败: " + e.message); }
      }
      fs.writeFileSync(file, JSON.stringify(rec, null, 2), "utf8");
      const trunc = rec.posts.filter(needsFull).length;
      if (v.stop !== 'reached-yesterday') process.exitCode = 1;
      console.log(JSON.stringify({ uid, file, stop: v.stop, fetched: v.fetched, today: v.today.length, merged: rec.post_count, truncated: trunc }));
      if (trunc > 0) console.error(`⚠️ ${uid}: ${trunc} 条正文被截断（~150字摘要），收尾必须跑 fill_full_text.js`);
    }
  } finally { ws.close(); }
})().catch((e) => { recordBlock('xueqiu', e.message); console.error("ERR: " + e.message); process.exitCode = 1; });
