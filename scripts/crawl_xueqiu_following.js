#!/usr/bin/env node
// 雪球「关注」时间线抓取 —— 抓当天（北京日期）关注的人发的帖子，可只保留高赞
//
// 前置：xq-browser 正在运行且已登录雪球
//   xq-browser start          # profile = ~/.cache/xq-browser，登录态在里面
//   （登录过期：xq-cdp nav https://xueqiu.com → 验证码登录 → 输码 → 点 .newLogin_modal__login__btn_viK）
//   cookie 另存一份：node $PREFIX/tmp/opencode/dump-cookies.js  → ~/.secrets/xq-cookies.json
//
// 用法:
//   node scripts/crawl_xueqiu_following.js                  # 今天，like > 10
//   node scripts/crawl_xueqiu_following.js --min-like=50    # 高赞阈值
//   node scripts/crawl_xueqiu_following.js --all            # 不过滤，全部今天的
//   node scripts/crawl_xueqiu_following.js --date=2026-11-27
//
// 输出: data/following/<YYYY-MM-DD>.json （按 id 去重，和已有文件合并）
// 接口: /v4/statuses/home_timeline.json?count=20&max_id=<next_max_id>（就是网页「关注」流）

const fs = require("fs");
const path = require("path");
const { mergePost } = require('./crawl_integrity');
const { browserPace } = require('./request_pace');
const { assertReady, recordBlock, browserAccess, throwIfException } = require('./access_cooldown');
const CDP = process.env.XQ_CDP || "http://127.0.0.1:9222";
const ROOT = path.resolve(__dirname, "..");

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const hit = argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : d;
};
const bjDate = (ms) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
const today = arg("date", bjDate(Date.now()));
const MIN_LIKE = argv.includes("--all") ? -1 : Number(arg("min-like", "10"));
const MAX_PAGES = Number(arg("max-pages", "80"));
const DRY = argv.includes("--dry");

// 今天 00:00 (北京) 的毫秒时间戳
const dayStartMs = Date.parse(`${today}T00:00:00+08:00`);

(async () => {
  assertReady('xueqiu');
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("没有可用的页面，先 xq-browser start");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  const send = (method, params) =>
    new Promise((res) => {
      const mid = ++id;
      pend.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
    });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      pend.get(m.id)(m.result);
      pend.delete(m.id);
    }
  };
  await new Promise((r) => (ws.onopen = r));

  try {
    // 页签可能停在别的域（查完微博登录态后常见），相对路径 fetch 会拿到 0 条
    const host = await send("Runtime.evaluate", { expression: "location.host", returnByValue: true });
    if (!host || !host.result || !String(host.result.value).includes("xueqiu")) {
      await send("Page.enable");
      await send("Page.navigate", { url: "https://xueqiu.com/" });
      await new Promise((r) => setTimeout(r, 3000));
      console.log("[nav] 页签不在雪球域，已跳回 https://xueqiu.com/");
    }
    const { expression } = {
      expression: `(async () => {
        ${browserPace}
        ${browserAccess}
        const TODAY = ${JSON.stringify(today)};
        const DAY_START = ${dayStartMs};
        const MAX_PAGES = ${MAX_PAGES};
        // 尽量带上真实浏览器会发的头；页面内 fetch 会自动带 Cookie/Referer
        const hdr = {
          "x-requested-with": "XMLHttpRequest",
          "accept": "application/json, text/plain, */*",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        };
        // 先像真人一样动一下页面再发请求（纯预热，不改变请求内容）
        const warmUp = async () => {
          window.scrollTo(0, 300 + Math.floor(Math.random() * 400));
          await sleep(1200 + Math.floor(Math.random() * 1300));
          window.scrollTo(0, 0);
          await sleep(600 + Math.floor(Math.random() * 900));
        };
        const strip = (s) => {
          const d = document.createElement("div");
          d.innerHTML = String(s || "");
          return (d.textContent || "").replace(/\\s+/g, " ").trim();
        };
        const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
        await warmUp();
        // 雪球对高频请求会吐 HTML 风控页（<script>function interceptOrigin...），不是 JSON；
        // 退避重试，别当成"没数据"。
        const getJson = async (url, tries = 4) => {
          for (let t = 0; t < tries; t++) {
            let r, txt;
            try {
              await requestPace();
              r = await fetch(url, { headers: hdr, credentials: "include" });
              txt = await r.text();
            } catch (e) {
              if (t === tries - 1) return { error: "fetch:" + e.message };
              await sleep([5000, 12000, 25000][t] || 25000);
              continue;
            }
            const body = txt.trim();
            try {
              checkAccess(r, body);
            } catch (e) {
              e.message += " | url=" + url + " | len=" + body.length + " | head=" + body.slice(0, 160).replace(/\\s+/g, " ");
              throw e;
            }
            if (body.startsWith("{")) {
              try { return JSON.parse(body); } catch (e) {}
            }
            if (t === tries - 1) {
              return { error: r.status >= 400 ? "HTTP " + r.status + " blocked" : "non-json blocked" };
            }
            await sleep([8000, 20000, 40000][t] || 40000);
          }
          return { error: "unreachable" };
        };

        let maxId = null;
        const seen = new Map();
        let pages = 0;
        let stopReason = "max-pages";
        let emptyTries = 0;

        for (let i = 0; i < MAX_PAGES; i++) {
          // 照抄网页自身的请求形态：source=user + max_id + 时间戳cache-buster，不带 count
          const url = "/v4/statuses/home_timeline.json?source=user"
            + (maxId ? "&max_id=" + maxId : "")
            + "&_=" + (Date.now() + Math.floor(Math.random() * 1000));
          const j = await getJson(url);
          if (!j || j.error || j.error_description) {
            stopReason = "api:" + (j && (j.error || j.error_description));
            break;
          }
          const batch = j.home_timeline || [];
          if (!batch.length) {
            // An empty page can be a transient filtered response, not necessarily
            // the end of the feed. Retry the same cursor before declaring exhaustion.
            emptyTries++;
            if (emptyTries <= 2) {
              await sleep(3000 * emptyTries);
              continue;
            }
            stopReason = "feed-exhausted";
            break;
          }
          emptyTries = 0;
          let minMs = Infinity;
          for (const s of batch) {
            if (!s || s.id == null) continue;
            if (s.created_at < minMs) minMs = s.created_at;
            if (!seen.has(String(s.id))) {
              const rt = s.retweeted_status || null;
              seen.set(String(s.id), {
                id: String(s.id),
                url: "https://xueqiu.com/" + s.user_id + "/" + s.id,
                author: (s.user && s.user.screen_name) || "",
                author_id: s.user_id,
                created_at: new Date(s.created_at).toISOString(),
                created_at_bj: new Date(s.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
                like_count: s.like_count || 0,
                reply_count: s.reply_count || 0,
                retweet_count: s.retweet_count || 0,
                is_retweet: !!s.retweet_status_id,
                retweet_from: rt ? (rt.user && rt.user.screen_name) || "" : null,
                text: strip(s.text || s.description || ""),
                text_truncated: !!s.truncated,
                time_before: s.timeBefore || null,
              });
            }
          }
          pages++;
          if (minMs < DAY_START) { stopReason = "reached-yesterday"; break; }
          const next = j.next_max_id;
          if (!next || String(next) === String(maxId)) { stopReason = "no-next"; break; }
          maxId = next;
          // 每翻 5 页停一次，模拟往下翻的手速停顿
          if (pages % 5 === 0) await sleep(4000 + Math.floor(Math.random() * 4000));
        }

        return { ok: true, pages, stopReason, items: [...seen.values()] };
      })()`,
      returnByValue: true,
      awaitPromise: true,
    };
    const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    throwIfException(res);
    const v = res && res.result ? res.result.value : null;
    if (!v || v.ok !== true) throw new Error("抓取失败: v=" + JSON.stringify(v).slice(0, 200) + " res=" + JSON.stringify(res).slice(0, 600));

    const all = v.items || [];
    // toLocaleString 的月份/日期可能不补零，不能用字符串前缀筛日期。
    const todays = all.filter((p) => {
      const ms = Date.parse(p.created_at);
      return ms >= dayStartMs && ms < dayStartMs + 86400000;
    });
    const hot = todays
      .filter((p) => p.like_count > MIN_LIKE)
      .sort((a, b) => b.like_count - a.like_count);

    const outDir = path.join(ROOT, "data", "following");
    const outFile = path.join(outDir, `${today}.json`);
    if (DRY) {
      console.log(JSON.stringify({ pages: v.pages, stopReason: v.stopReason, fetched: all.length, today_total: todays.length, hot_total: hot.length }, null, 1));
      console.log(todays.slice(0, 5).map((p) => `${p.like_count}赞 ${p.author} ${p.text.slice(0, 40)}`).join("\n"));
      return;
    }
    fs.mkdirSync(outDir, { recursive: true });

    let rec = {
      date: today,
      window: "today",
      source: "xueqiu-home-timeline-cdp",
      min_like: MIN_LIKE,
      crawled_at_beijing: new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
      pages: v.pages,
      stop_reason: v.stopReason,
      coverage: v.stopReason === "reached-yesterday" ? "reached-day-boundary" : v.stopReason === "feed-exhausted" ? "feed-exhausted" : "unverified",
      fetched_total: all.length,
      today_total: todays.length,
      hot_total: hot.length,
      posts: hot,
    };
    let prevRec = null;
    if (fs.existsSync(outFile)) {
      try {
        const prev = JSON.parse(fs.readFileSync(outFile, "utf8"));
        prevRec = prev;
        const byId = new Map((prev.posts || []).map((p) => [p.id, p]));
        for (const p of hot) byId.set(p.id, mergePost(byId.get(p.id), p));
        rec.posts = [...byId.values()].sort((a, b) => b.like_count - a.like_count);
        rec.hot_total = rec.posts.length;
        rec.today_total = Math.max(rec.today_total || 0, prev.today_total || 0);
        rec.fetched_total = Math.max(rec.fetched_total || 0, prev.fetched_total || 0);
      } catch (e) { console.error("[warn] 合并旧文件失败: " + e.message); }
    }
    rec.first_crawled_at = (prevRec && (prevRec.first_crawled_at || prevRec.crawled_at_beijing)) || rec.crawled_at_beijing;
    fs.writeFileSync(outFile, JSON.stringify(rec, null, 2), "utf8");
    // Preserve all observed records, not only high-like posts, for author reconciliation.
    const observedFile = path.join(outDir, `${today}.observed.json`);
    const previous = fs.existsSync(observedFile) ? JSON.parse(fs.readFileSync(observedFile, 'utf8')) : { posts: [] };
    const observed = new Map((previous.posts || []).map(p => [String(p.id), p]));
    for (const p of todays) observed.set(String(p.id), mergePost(observed.get(String(p.id)), p));
    fs.writeFileSync(observedFile, JSON.stringify({ date: today, source: rec.source, stop_reason: v.stopReason, crawled_at_beijing: rec.crawled_at_beijing, posts: [...observed.values()] }, null, 2));
    const exhaustedWithToday = v.stopReason === 'feed-exhausted' && todays.length > 0;
    if (v.stopReason !== 'reached-yesterday' && !exhaustedWithToday) process.exitCode = 1;
    console.log(
      JSON.stringify(
        { file: outFile, pages: v.pages, stop: v.stopReason, fetched: all.length, today_total: todays.length, hot_total: rec.hot_total },
        null,
        1
      )
    );
  } finally {
    ws.close();
  }
})().catch((e) => {
  recordBlock('xueqiu', e.message);
  console.error("ERR: " + e.message);
  process.exit(1);
});
