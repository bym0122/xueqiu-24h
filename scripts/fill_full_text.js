#!/usr/bin/env node
// Fill every saved channel (posts AND hot copies), deduplicated by detail URL.
// --platform=weibo allows a separate repair while Snowball is cooling down.
const fs = require('fs');
const path = require('path');
const { dayFiles, entries, needsFull, postKey } = require('./crawl_integrity');
const { requestPace } = require('./request_pace');
const { assertReady, recordBlock, browserAccess, throwIfException } = require('./access_cooldown');
const args = process.argv.slice(2);
const option = name => args.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
const date = option('date');
const platform = option('platform');
const dry = args.includes('--dry');
const delay = Math.max(2500, Number(process.env.FILL_SLEEP || 2500));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => String(s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const CDP = process.env.XQ_CDP || 'http://127.0.0.1:9222';

(async () => {
  const files = [...new Set([...(date ? dayFiles(date) : []), ...args.filter(a => a.endsWith('.json')).map(f => path.resolve(f))])];
  if (!files.length) throw new Error('Pass --date=YYYY-MM-DD or JSON paths');
  const docs = files.map(file => ({ file, rec: JSON.parse(fs.readFileSync(file, 'utf8')) }));
  const all = docs.flatMap(d => entries(d.rec));
  const cache = new Map();
  for (const p of all) if (!needsFull(p) && p.text_full && postKey(p)) cache.set(postKey(p), p);
  const jobs = new Map();
  for (const p of all) {
    const key = postKey(p);
    if (!needsFull(p) || !key || !/^https:\/\/(?:www\.)?(?:xueqiu\.com|weibo\.com)\//.test(key)) continue;
    if (platform && key.includes('weibo.com') !== (platform === 'weibo')) continue;
    if (!jobs.has(key)) jobs.set(key, p);
  }
  if (dry) { console.log(JSON.stringify({ files: files.length, unique_pending: jobs.size, urls: [...jobs.keys()] }, null, 2)); return; }
  const pages = await (await fetch(`${CDP}/json/list`)).json();
  const page = pages.find(p => p.type === 'page');
  if (!page) throw new Error('Start xq-browser first');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let serial = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 45000);
    pending.set(id, m => { clearTimeout(timer); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  let navigationBlocked = null, activePlatform = null;
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Network.responseReceived' && m.params?.type === 'Document' && [403, 429].includes(m.params.response?.status)) {
      const response = m.params.response;
      navigationBlocked = { status: response.status, observedAt: Date.now(),
        retryAfter: Object.entries(response.headers || {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] ?? null };
    }
    const done = pending.get(m.id); if (done) { pending.delete(m.id); done(m); }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      try { throwIfException(result); }
      catch (error) { if (activePlatform) recordBlock(activePlatform, error.message); throw error; }
    }
    return result.result?.value;
  };
  let fixed = 0, failed = 0;
  const save = () => {
    for (const d of docs) {
      let changed = false;
      for (const p of entries(d.rec)) {
        const full = cache.get(postKey(p));
        if (!full || (p.text === full.text && p.text_full && p.detail_parser_version === full.detail_parser_version && !needsFull(p))) continue;
        if (p.text && p.text !== full.text && !p.text_before_full) p.text_before_full = p.text;
        p.text = full.text;
        p.text_full = true;
        p.text_truncated = false;
        p.text_full_source = full.text_full_source;
        p.text_filled_at = full.text_filled_at;
        for (const k of ['literal_ellipsis_verified', 'detail_parser_version', 'images', 'image_only']) {
          if (Object.hasOwn(full, k)) p[k] = full[k];
        }
        delete p.text_unavailable_reason;
        changed = true;
      }
      if (changed) fs.writeFileSync(d.file, JSON.stringify(d.rec, null, 2));
    }
  };
  try {
    await send('Page.enable');
    await send('Network.enable');
    let host = '';
    for (const [url, post] of jobs) {
      if (cache.has(url)) continue;
      const sourcePlatform = url.includes('weibo.com') ? 'weibo' : 'xueqiu';
      activePlatform = sourcePlatform;
      assertReady(sourcePlatform);
      await requestPace();
      let info;
      if (url.includes('weibo.com')) {
        if (host !== 'weibo') {
          await send('Page.navigate', { url: 'https://m.weibo.cn/' }); await sleep(delay); host = 'weibo';
        }
        const bid = url.split('/').filter(Boolean).pop();
        info = await evaluate(`(async()=>{
          ${browserAccess}
          const r = await fetch('/statuses/extend?id=' + ${JSON.stringify(bid)}, { credentials: 'include' });
          const raw = await r.text();
          checkAccess(r, raw);
          if (!raw.trim().startsWith('{')) return { error: 'non-json' };
          const j = JSON.parse(raw);
          const html = j.data && j.data.longTextContent;
          if (!j.ok || !html) return { error: 'unavailable' };
          const el = document.createElement('div'); el.innerHTML = html.replace(/<br\\s*\\/?>/gi, '\\n');
          return { text: el.textContent, verified: true };
        })()`);
      } else {
        // The legacy statuses/show.json endpoint returns 403. Use the real detail page.
        host = 'xueqiu';
        navigationBlocked = null;
        await send('Page.navigate', { url }); await sleep(delay);
        if (navigationBlocked) {
          const waf = await evaluate(`(()=> /interceptOrigin|aliyun_waf|滑动验证|安全验证/.test(document.documentElement.innerHTML))()`);
          if (waf) navigationBlocked.kind = 'waf';
          recordBlock('xueqiu', navigationBlocked);
          throw new Error('BLOCKED: xueqiu document HTTP ' + navigationBlocked.status + '; stopped current run');
        }
        const id = url.split('/').filter(Boolean).pop();
        info = await evaluate(`(()=>{
          const pageText = document.body.innerText || '';
          const blocked = /interceptOrigin|aliyun_waf/.test(document.documentElement.innerHTML) || /滑动验证|访问异常|安全验证|访问提示|请求异常已被安全策略拦截/.test(pageText.slice(0,1200));
          if (blocked) return { blocked: true, reason: 'WAF' };
          if (!location.pathname.endsWith('/' + ${JSON.stringify(id)})) return { error: 'redirect' };
          const el = document.querySelector('.article__bd__detail') || document.querySelector('.article__bd');
          if (!el) return { error: 'no-detail' };
          // Read the LIVE rendered node: detached textContent includes hidden source attribution.
          const text = el.innerText || '';
          if (/^原帖已被作者删除$|^该内容已删除$/.test(text.trim())) return { error: 'author-deleted', unavailable: true };
          const images = [...el.querySelectorAll('img')].map(img => ({ url: img.currentSrc || img.src, alt: img.alt || '' }));
          const collapsed = [...el.querySelectorAll('a,button')].some(e => /^(展开|查看)?全文$/.test(e.innerText.trim()));
          return { text, images, verified: true, collapsed };
        })()`);
      }
      if (info?.blocked) {
        recordBlock(sourcePlatform, info.reason || 'BLOCKED');
        throw new Error(`BLOCKED: ${info.reason || 'unknown'}; stopped current run (${url})`);
      }
      const full = { text: clean(info?.text), text_full: true, text_truncated: false,
        text_full_source: url.includes('weibo.com') ? 'weibo-statuses-extend' : 'xueqiu-detail-page',
        text_filled_at: new Date().toISOString() };
      if (full.text_full_source === 'xueqiu-detail-page') {
        full.detail_parser_version = 2;
        full.images = info?.images || [];
        full.image_only = !full.text && full.images.length > 0;
        // An author can end a complete post with an ellipsis. Accept it only after
        // the actual detail body matches the saved API body and has no expand control.
        full.literal_ellipsis_verified = info?.verified && !info.collapsed && post.text_truncated === false
          && /(?:…|\.{3})$/.test(full.text)
          && full.text.replace(/\s/g, '') === String(post.text || '').replace(/\s/g, '');
      }
      if (info?.unavailable) {
        for (const p of all) if (postKey(p) === url) {
          p.text_unavailable_reason = info.error;
          p.text_full = false;
          p.text_checked_at = new Date().toISOString();
        }
        for (const d of docs) fs.writeFileSync(d.file, JSON.stringify(d.rec, null, 2));
      }
      if (!info?.verified || needsFull(full)) {
        failed++; console.error(`[unresolved] ${url} ${info?.error || 'still truncated/empty'}`);
      } else {
        cache.set(url, full); fixed++;
        console.log(`[full] ${url} ${String(post.text).length} -> ${full.text.length}`);
      }
      save(); // Checkpoint on every item: a later block never discards earlier repairs.
    }
  } finally { save(); ws.close(); }
  const unresolved = all.filter(needsFull).length;
  console.log(JSON.stringify({ files: files.length, unique_fixed: fixed, failed, unresolved_saved_copies: unresolved }));
  if (failed || (!platform && unresolved)) process.exitCode = 1;
})().catch(e => { console.error('ERR: ' + e.message); process.exitCode = 1; });
