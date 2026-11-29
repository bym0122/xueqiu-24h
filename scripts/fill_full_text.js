#!/usr/bin/env node
// 补齐雪球帖子的「全文」——列表接口的 description 只给约 150 字的摘要，
// 全文在帖子详情页里（.article__bd__detail）。本脚本逐条打开详情页取全文覆盖。
//
// 用法:
//   node scripts/fill_full_text.js data/stock_hot/SH601872_2026-11-29_19-00.json [...]
//   node scripts/fill_full_text.js --date=2026-11-29            # 该日全部 stock_hot + 三作者雪球
//   node scripts/fill_full_text.js --date=2026-11-29 --dry      # 只看哪些条目会补
//
// 前置: xq-browser start（登录态）
// 说明: 每条之间停 2.5s，被挡（HTML 风控页 / 取不到）就跳过，不做重试轰炸。
const fs = require("fs");
const path = require("path");
const CDP = process.env.XQ_CDP || "http://127.0.0.1:9222";
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const dateArg = (args.find((a) => a.startsWith("--date=")) || "").split("=")[1];
const SLEEP = Number(process.env.FILL_SLEEP || 2500);

const isTruncated = (s) => /…$/.test(s) || /\.\.\.$/.test(s);
const clean = (s) => String(s || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

function targets() {
  const out = [];
  if (dateArg) {
    const date = dateArg;
    for (const f of fs.readdirSync(path.join(ROOT, "data", "stock_hot"))) {
      if (f.includes(date)) out.push(path.join(ROOT, "data", "stock_hot", f));
    }
    for (const uid of ["9493911686", "1910783512", "8790885129"]) {
      const p = path.join(ROOT, "data", "xueqiu", uid, `${date}.json`);
      if (fs.existsSync(p)) out.push(p);
    }
  }
  for (const a of args) if (a.endsWith(".json")) out.push(path.resolve(a));
  return [...new Set(out)];
}

(async () => {
  const files = targets();
  if (!files.length) { console.log("用法: node scripts/fill_full_text.js <json...> | --date=YYYY-MM-DD"); process.exit(1); }

  const list = await (await fetch(`${CDP}/json/list`)).json();
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("没有页面，先 xq-browser start");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  const send = (m, p) => new Promise((r) => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); } };
  await new Promise((r) => (ws.onopen = r));

  const READ_EXPR = `(() => {
    const pick = (sels) => { for (const s of sels) { const e = document.querySelector(s); if (e && e.innerText && e.innerText.trim().length > 20) return e.innerText; } return null; };
    const body = pick(['.article__bd__detail', '.article__bd', '.status-content', '.timeline__item__content']);
    return JSON.stringify({
      url: location.href,
      title: document.title,
      blocked: /抱歉|访问异常|请稍后再试/.test(document.body.innerText.slice(0, 400)) && !body,
      text: body || null,
    });
  })()`;

  let fixed = 0, skipped = 0;
  try {
    await send("Page.enable");
    for (const file of files) {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      const arr = Array.isArray(rec.hot) ? rec.hot : Array.isArray(rec.posts) ? rec.posts : null;
      if (!arr) { console.log(`[skip] ${path.basename(file)}: 没有 hot/posts 数组`); continue; }
      let changed = 0;
      for (const it of arr) {
        const text = String(it.text || "");
        const url = it.link || it.url;
        if (!url || !isTruncated(text.trim())) continue;
        if (DRY) { console.log(`[dry] ${it.user || it.author || ''} ${url} (${text.length} 字)`); skipped++; continue; }

        const res = await send("Page.navigate", { url });
        await new Promise((r) => setTimeout(r, SLEEP));
        const ev = await send("Runtime.evaluate", { expression: READ_EXPR, returnByValue: true, awaitPromise: false });
        let info = null;
        try { info = ev && ev.result && ev.result.value ? JSON.parse(ev.result.value) : null; } catch (e) { info = null; }
        if (!info || !info.text) { console.log(`[miss] ${url} 取不到全文`); skipped++; continue; }

        const full = clean(info.text);
        if (full.length > text.length) {
          it.text = full;
          it.text_full = true;
          it.text_len_page = full.length;
          changed++; fixed++;
          console.log(`[ok] ${(it.user || it.author || "").padEnd(10)} ${text.length} → ${full.length} 字  ${url}`);
        } else {
          console.log(`[same] ${url} 页面文本并不更长（${full.length} vs ${text.length}）`);
          skipped++;
        }
      }
      if (changed > 0) {
        rec.text_filled_at = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
        fs.writeFileSync(file, JSON.stringify(rec, null, 2), "utf8");
        console.log(`[save] ${path.basename(file)} 更新 ${changed} 条`);
      }
    }
  } finally { ws.close(); }
  console.log(JSON.stringify({ files: files.length, fixed, skipped }));
})().catch((e) => { console.error("ERR: " + e.message); process.exit(1); });
