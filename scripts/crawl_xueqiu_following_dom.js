#!/usr/bin/env node
// 雪球「关注」流 —— DOM 版（接口被 WAF 拦时的后备）
//
// 与 crawl_xueqiu_following.js 的区别：
//   接口版走 /v4/statuses/home_timeline.json，该接口属重点保护对象，容易被阿里云 WAF 拦；
//   本脚本不直连接口，只在已登录的页面里滚动、读 article.timeline__item。
//
// 前置：xq-browser 正在运行且已登录雪球
// 用法:
//   node scripts/crawl_xueqiu_following_dom.js            # 今天，like > 10
//   node scripts/crawl_xueqiu_following_dom.js --all      # 不过滤
//   node scripts/crawl_xueqiu_following_dom.js --dry      # 只看统计
//   node scripts/crawl_xueqiu_following_dom.js --rounds=8 # 最多滚 8 轮
//
// 输出: data/following/<YYYY-MM-DD>.json（与接口版同 schema，source 标记为 dom）

const fs = require("fs");
const path = require("path");
const { mergePost } = require('./crawl_integrity');
const { assertReady, recordBlock, throwIfException } = require('./access_cooldown');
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
const ROUNDS = Number(arg("rounds", "10"));
const DRY = argv.includes("--dry");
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
    const host = await send("Runtime.evaluate", { expression: "location.host", returnByValue: true });
    if (!host || !host.result || !String(host.result.value).includes("xueqiu")) {
      await send("Page.enable");
      await send("Page.navigate", { url: "https://xueqiu.com/" });
      await new Promise((r) => setTimeout(r, 4000));
      console.log("[nav] 页签不在雪球域，已跳回 https://xueqiu.com/");
    }

    const expr = `(async () => {
      const DAY_START = ${dayStartMs};
      const ROUNDS = ${ROUNDS};
      const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
      const blocked = () => /访问提示|请求异常已被安全策略拦截|滑动验证|安全验证/.test((document.title || '') + '\\n' + (document.body && document.body.innerText || '').slice(0, 2500));
      if (blocked()) return { ok: false, blocked: true, title: document.title || '' };

      // 把「20秒前 / 53分钟前 / 3小时前 / 昨天」换算成毫秒
      const relToMs = (t) => {
        const now = Date.now();
        if (!t) return null;
        if (/昨天/.test(t)) return now - 86400000;
        if (/前天/.test(t)) return now - 2 * 86400000;
        const m = t.match(/(\\d+)\\s*(秒|分钟|小时|天)前/);
        if (!m) return null;
        const n = Number(m[1]);
        const unit = { 秒: 1000, 分钟: 60000, 小时: 3600000, 天: 86400000 }[m[2]];
        return now - n * unit;
      };

      const pick = () => {
        const out = [];
        for (const a of document.querySelectorAll('article.timeline__item')) {
          const links = [...a.querySelectorAll('a')];
          // 帖子链接形如 /<uid>/<statusId>
          const post = links.map(e => e.getAttribute('href') || '').find(h => /^\\/\\d+\\/\\d+$/.test(h));
          if (!post) continue;
          const [, uid, sid] = post.split('/');
          const body = a.innerText || '';
          const texts = links.map(e => (e.innerText || '').trim());
          // 时间形如「2分钟前· 来自iPhone」「昨天· 来自雪球」
          const timeText = (texts.find(s => /\\d+\\s*(秒|分钟|小时|天)前|昨天|前天/.test(s)) || '');
          // 底部按钮顺序固定：转发 / 讨论 / 赞 / 收藏，取第 3 个的纯数字
          const controls = [...a.querySelectorAll('a.timeline__item__control')]
            .filter(e => !/item__min/.test(e.className));
          const likeText = (controls[2] && controls[2].innerText || '').replace(/\\s+/g, '');
          const likes = Number((likeText.match(/\\d+/) || [])[0] || 0);
          const text = (a.querySelector('.timeline__item__content') || a).innerText || '';
          out.push({
            id: sid,
            url: 'https://xueqiu.com/' + uid + '/' + sid,
            author: (texts.find(s => s && !/\\d+\\s*(秒|分钟|小时|天)前|昨天|前天|^\\d+$/.test(s) && !/收起|展开|查看图片|查看对话|网页链接|投诉|收藏|转发|讨论|^赞/.test(s) && s.length < 30) || ''),
            author_id: Number(uid),
            created_ms: relToMs(timeText),
            time_text: timeText,
            like_count: likes,
            text: text.replace(/\\s+/g, ' ').trim(),
          });
        }
        return out;
      };

      let prevCount = 0, stable = 0, rounds = 0, reachedOld = false;
      for (let i = 0; i < ROUNDS; i++) {
        window.scrollTo(0, document.body.scrollHeight);
        await sleep(1800);
        if (blocked()) return { ok: false, blocked: true, title: document.title || '' };
        rounds++;
        const got = pick();
        if (got.length === prevCount) {
          stable++;
          if (stable >= 3) break;
        } else {
          stable = 0;
          prevCount = got.length;
        }
        if (got.some(p => p.created_ms && p.created_ms < DAY_START)) { reachedOld = true; break; }
      }
      return { ok: true, rounds, reachedOld, items: pick() };
    })()`;

    const res = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    throwIfException(res);
    const v = res && res.result ? res.result.value : null;
    if (v?.blocked) throw new Error('CRAWL_ACCESS ' + JSON.stringify({ status: 200, kind: 'waf', retryAfter: null, observedAt: Date.now(), pageTitle: v.title || null }));
    if (!v || v.ok !== true) throw new Error("抓取失败: " + JSON.stringify(res).slice(0, 400));

    const all = v.items || [];
    const todays = all.filter((p) => p.created_ms && p.created_ms >= dayStartMs && p.created_ms < dayStartMs + 86400000);
    const hot = todays
      .filter((p) => p.like_count > MIN_LIKE)
      .sort((a, b) => b.like_count - a.like_count)
      .map((p) => ({ ...p, created_at: new Date(p.created_ms).toISOString() }));

    const outDir = path.join(ROOT, "data", "following");
    const outFile = path.join(outDir, `${today}.json`);
    if (DRY) {
      console.log(JSON.stringify({ rounds: v.rounds, fetched: all.length, today_total: todays.length, hot_total: hot.length }, null, 1));
      console.log(hot.slice(0, 5).map((p) => `${p.like_count}赞 ${p.author} ${p.text.slice(0, 40)}`).join("\n"));
      return;
    }
    fs.mkdirSync(outDir, { recursive: true });

    let rec = {
      date: today,
      window: "today",
      source: "xueqiu-home-timeline-dom",
      min_like: MIN_LIKE,
      crawled_at_beijing: new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
      rounds: v.rounds,
      stop_reason: v.reachedOld ? "reached-yesterday" : "dom-stable",
      coverage: v.reachedOld ? "reached-day-boundary" : "unverified",
      fetched_total: all.length,
      today_total: todays.length,
      hot_total: hot.length,
      posts: hot,
    };
    if (fs.existsSync(outFile)) {
      try {
        const prev = JSON.parse(fs.readFileSync(outFile, "utf8"));
        const byId = new Map((prev.posts || []).map((p) => [String(p.id), p]));
        for (const p of hot) byId.set(String(p.id), mergePost(byId.get(String(p.id)), p));
        rec.posts = [...byId.values()].sort((a, b) => b.like_count - a.like_count);
        rec.hot_total = rec.posts.length;
        rec.today_total = Math.max(rec.today_total || 0, prev.today_total || 0);
        rec.fetched_total = Math.max(rec.fetched_total || 0, prev.fetched_total || 0);
        rec.first_crawled_at = prev.first_crawled_at || prev.crawled_at_beijing || rec.crawled_at_beijing;
      } catch (e) { console.error("[warn] 合并旧文件失败: " + e.message); }
    }
    fs.writeFileSync(outFile, JSON.stringify(rec, null, 2), "utf8");

    const observedFile = path.join(outDir, `${today}.observed.json`);
    const previous = fs.existsSync(observedFile) ? JSON.parse(fs.readFileSync(observedFile, "utf8")) : { posts: [] };
    const observed = new Map((previous.posts || []).map((p) => [String(p.id), p]));
    for (const p of todays) observed.set(String(p.id), mergePost(observed.get(String(p.id)), p));
    fs.writeFileSync(observedFile, JSON.stringify({ date: today, source: rec.source, stop_reason: rec.stop_reason, crawled_at_beijing: rec.crawled_at_beijing, posts: [...observed.values()] }, null, 2));

    if (!v.reachedOld && todays.length === 0) process.exitCode = 1;
    console.log(JSON.stringify({ file: outFile, rounds: v.rounds, stop: rec.stop_reason, fetched: all.length, today_total: todays.length, hot_total: rec.hot_total }, null, 1));
  } finally {
    ws.close();
  }
})().catch((e) => {
  recordBlock('xueqiu', e.message);
  console.error("ERR: " + e.message);
  process.exit(1);
});
