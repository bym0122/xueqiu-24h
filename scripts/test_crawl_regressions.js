#!/usr/bin/env node
// Offline regression checks: executes the actual pagination expression with mocked API pages.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, 'crawl_stock_hot.js'), 'utf8');
const start = source.indexOf('const expression = `', source.indexOf('for (const { ticker, name }'));
assert(start >= 0);
const end = source.indexOf('`;', start + 20) + 2;
const dayStart = Date.parse('2026-12-01T00:00:00+08:00');
const { browserPace } = require('./request_pace');
const { browserAccess, decision, retryAfterUntil, throwIfException } = require('./access_cooldown');
const template = { DAY_START: dayStart, ticker: 'SH601872', browserPace, browserAccess };
vm.runInNewContext(source.slice(start, end).replace('const expression =', 'globalThis.expression ='), template);
async function run(pages) {
  let calls = 0;
  const context = {
    document: { createElement: () => ({ textContent: '', set innerHTML(s) { this.textContent = s; } }) },
    fetch: async () => ({ text: async () => JSON.stringify({ list: pages[calls++] || [] }) }),
    setTimeout: fn => fn(),
  };
  return { result: await vm.runInNewContext(template.expression, context), calls };
}
const post = (id, time = dayStart + 1000) => ({ id, created_at: time, user_id: 1 });
(async () => {
  const short = await run([Array.from({ length: 18 }, (_, i) => post(i)), [post(20)], [post(21, dayStart - 1)]]);
  assert.equal(short.calls, 3);
  assert.equal(short.result.stop, 'reached-yesterday');
  assert.equal(short.result.today.length, 19);
  const repeat = await run([[post(1)], [post(1)]]);
  assert.equal(repeat.result.stop, 'no-progress');
  assert.equal(repeat.calls, 2);
  const empty = await run([[post(1)], []]);
  assert.equal(empty.result.stop, 'empty');
  const following = fs.readFileSync(path.join(__dirname, 'crawl_xueqiu_following.js'), 'utf8');
  const from = following.indexOf('const todays = all.filter(');
  const to = following.indexOf('const hot =', from);
  const sandbox = { dayStartMs: dayStart, all: [
    { created_at: new Date(dayStart).toISOString(), created_at_bj: '2026/12/1 00:00:00' },
    { created_at: new Date(dayStart - 1).toISOString() },
    { created_at: new Date(dayStart + 86400000).toISOString() },
  ] };
  vm.runInNewContext(following.slice(from, to).replace('const todays =', 'globalThis.todays ='), sandbox);
  assert.equal(sandbox.todays.length, 1);
  const authorSource = fs.readFileSync(path.join(__dirname, 'crawl_xueqiu_author.js'), 'utf8');
  const astart = authorSource.indexOf('const expression = `');
  const aend = authorSource.indexOf('`;', astart + 20) + 2;
  const at = { DAY_START: dayStart, uid: '1910783512', browserPace, browserAccess };
  vm.runInNewContext(authorSource.slice(astart, aend).replace('const expression =', 'globalThis.expression ='), at);
  async function authorRun(pages) {
    let calls = 0;
    const result = await vm.runInNewContext(at.expression, {
      document: { createElement: () => ({ textContent: '', set innerHTML(s) { this.textContent = s; } }) },
      fetch: async () => ({ text: async () => JSON.stringify({ statuses: pages[calls++] || [] }) }),
      setTimeout: fn => fn(),
    });
    return { result, calls };
  }
  const author = await authorRun([[post(1)], [post(2)], [post(3, dayStart - 1)]]);
  assert.equal(author.calls, 3, 'author short page must continue');
  assert.equal(author.result.today.length, 2);
  assert.equal(author.result.stop, 'reached-yesterday');
  assert.equal((await authorRun([[post(1)], [post(1)]])).result.stop, 'no-progress');
  assert.equal((await authorRun([[post(1)], []])).result.stop, 'empty');
  // 置顶老帖排在第一页最前：不能因此误判“已翻到昨天”，必须继续翻到第2页把今天的帖子取全。
  const pinned = await authorRun([
    [{ id: 900, created_at: dayStart - 200 * 86400000, user_id: 1 }, post(1)],
    [post(2)],
    [post(3, dayStart - 1)],
  ]);
  assert.equal(pinned.calls, 3, 'pinned old post must not stop pagination early');
  assert.equal(pinned.result.today.length, 2, 'today posts from page2 must be included past a pinned post');
  assert.equal(pinned.result.stop, 'reached-yesterday');
  const quoted = await authorRun([[
    {
      id: 10, created_at: dayStart + 1000, user_id: 8790885129, retweet_status_id: 99,
      text: '我的评论', retweeted_status: {
        id: 99, user_id: 2, created_at: dayStart - 5000, text: '原帖内容',
        user: { id: 2, screen_name: '原作者' }, pic: 'https://a.jpg,https://b.jpg',
      },
    },
    post(11, dayStart - 1),
  ]]);
  const quotedPost = quoted.result.today[0];
  assert.equal(quotedPost.retweet_from, '原作者', 'xueqiu quoted author captured');
  assert.equal(quotedPost.retweeted_status.text, '原帖内容');
  assert.equal(quotedPost.retweeted_status.pics.join(','), 'https://a.jpg,https://b.jpg');
  const weiboSource = fs.readFileSync(path.join(__dirname, 'crawl_weibo_today.js'), 'utf8');
  const wstart = weiboSource.indexOf('const expression = `');
  const wend = weiboSource.indexOf('`;', wstart + 20) + 2;
  const { collectWeiboReplies } = require('./weibo_replies');
  const wt = { DAY_START: Date.parse('2026-12-20T00:00:00+08:00'), uid: '3962719063', MAX_PAGES: 1, browserPace, browserAccess, collectWeiboReplies, repliesRemaining: 2 };
  vm.runInNewContext(weiboSource.slice(wstart, wend).replace('const expression =', 'globalThis.expression ='), wt);
  const wb = await vm.runInNewContext(wt.expression, {
    AbortSignal,
    document: { createElement: () => ({
      content: { textContent: '', querySelectorAll: () => [] },
      set innerHTML(s) { this.content.textContent = s; },
    }) },
    fetch: async url => ({
      status: 200, headers: { get: () => null },
      text: async () => JSON.stringify(url.startsWith('/comments/hotflow?') ? {
        ok: 1, data: { max_id: 0, data: [{ idstr: '10', like_count: 10, total_number: 1 }] },
      } : url.startsWith('/comments/hotFlowChild?cid=10&') ? {
        ok: 1, data: { max_id: 0, data: [{ idstr: '11', like_count: 11, text: '高赞子回复' }] },
      } : {
        ok: 1, data: {
          cardlistInfo: {},
          cards: [{
            mblog: {
              id: 50, created_at: 'Sun Dec 20 07:47:13 +0800 2026', raw_text: '转发微博', bid: 'abc',
              retweeted_status: {
                id: 49, user: { id: 2, screen_name: '原作者' }, created_at: 'Sat Dec 19 11:26:52 +0800 2026',
                raw_text: '原帖<b>正文</b>', bid: 'xyz', pics: [{ large: { url: 'https://img' } }],
              },
            },
          }, { mblog: { id: 48, created_at: 'Sat Dec 19 11:26:52 +0800 2026' } }],
        },
      }),
    }),
    setTimeout: fn => fn(),
  });
  assert.equal(wb.today.length, 1);
  assert.equal(wb.today[0].retweet_from, '原作者', 'weibo retweet author captured');
  assert.equal(wb.today[0].retweeted_status.text, '原帖正文');
  assert.equal(wb.today[0].retweeted_status.url, 'https://weibo.com/2/xyz');
  assert.equal(wb.today[0].retweeted_status.pics.join(','), 'https://img');
  assert.equal(wb.stop, 'reached-yesterday');
  assert.equal(wb.replies_requests, 2);
  assert.equal(wb.today[0].replies_hot.length, 1);
  assert.equal(wb.today[0].replies_hot[0].text, '高赞子回复');
  assert.equal(wb.today[0].replies_hot[0].parent_id, '10');
  // A timeline timeout is not a login wall or a successful empty day.
  let attempts = 0;
  const timedOut = await vm.runInNewContext(wt.expression, {
    AbortSignal, setTimeout: fn => fn(),
    fetch: async (url, options) => {
      attempts++;
      assert(options.signal instanceof AbortSignal);
      throw new DOMException('request stalled', 'TimeoutError');
    },
  });
  assert.equal(attempts, 3);
  assert.equal(timedOut.stop, 'page-1:request-timeout');
  // Exercise the CLI's real socket lifecycle without a browser or disk writes.
  for (const [mode, reason] of [['connect', 'connect: timeout'], ['freeze', 'Page.enable: timeout'],
    ['disconnect', 'Page.enable: disconnected'], ['error', 'Page.enable: rejected']]) {
    let closed = false, message = '';
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      constructor() { if (mode !== 'connect') queueMicrotask(() => this.onopen()); }
      send(raw) {
        if (mode === 'disconnect') this.onclose();
        if (mode === 'error') this.onmessage({ data: JSON.stringify({ id: JSON.parse(raw).id, error: { message: 'rejected' } }) });
      }
      close() { closed = true; }
    }
    const cli = { argv: ['node', 'crawler', '1'], env: {} };
    await vm.runInNewContext(weiboSource, {
      process: cli, __dirname, WebSocket: FakeSocket, AbortSignal, queueMicrotask,
      require: name => name === './access_cooldown' ? { assertReady() {}, recordBlock() {} } : require(name),
      fetch: async () => ({ json: async () => [{ type: 'page' }] }),
      console: { error: s => { message = s; } },
      setTimeout: fn => setTimeout(fn, 5), clearTimeout,
    });
    assert.equal(cli.exitCode, 1);
    assert(closed && message.includes(reason), `${mode}: ${message}`);
  }
  for (const [status, body] of [[200, '{"ok":-100}'], [401, ''], [429, '']]) {
    let calls = 0;
    await assert.rejects(vm.runInNewContext(wt.expression, {
      AbortSignal, setTimeout: fn => fn(),
      fetch: async () => { calls++; return { status, text: async () => body }; },
    }), /WEIBO_STOP|CRAWL_ACCESS/);
    assert.equal(calls, 1);
  }
  let blockedCalls = 0;
  await assert.rejects(() => vm.runInNewContext(at.expression, {
    fetch: async () => { blockedCalls++; return { status: 403, text: async () => '<html>Denied</html>' }; },
    setTimeout: fn => fn(),
  }), /403/);
  assert.equal(blockedCalls, 1, '403 must stop immediately without retrying');
  const base = Date.parse('2026-12-02T06:00:00Z');
  assert.equal(decision('HTTP 403', base), null, 'plain 403 has no platform cooldown');
  assert.equal(decision({ status: 403 }, base), null);
  assert.equal(decision({ status: 429, retryAfter: '120', observedAt: base }, base).until, base + 120000);
  assert.equal(decision({ status: 429, retryAfter: '7', observedAt: base }, base).until, base + 7000);
  assert.equal(decision({ status: 429, retryAfter: new Date(base + 45000).toUTCString() }, base).until, base + 45000);
  assert.equal(decision({ status: 429, retryAfter: '0', observedAt: base }, base).until, base);
  assert.equal(decision({ status: 429, retryAfter: new Date(base - 1000).toUTCString() }, base).until, base);
  assert.equal(decision({ status: 429 }, base).source, 'local-fallback-120s-no-valid-header');
  assert.equal(decision({ status: 429, retryAfter: 'invalid' }, base).until, base + 120000);
  assert.equal(retryAfterUntil('1.5', base), null);
  assert.equal(decision({ status: 403, kind: 'waf' }, base).until, base + 7200000);
  let rateCalls = 0, rateError;
  try {
    await vm.runInNewContext(at.expression, {
      fetch: async () => { rateCalls++; return { status: 429, headers: { get: () => '120' }, text: async () => 'Rate limit' }; },
      setTimeout: fn => fn(),
    });
  } catch (error) { rateError = error; }
  assert.equal(rateCalls, 1, '429 stops immediately; no retry before Retry-After');
  const ratePolicy = decision(rateError.message, base);
  assert.equal(ratePolicy.source, 'server-retry-after', 'browser exception must preserve the response header');
  assert.equal(ratePolicy.retry_after, '120');
  assert.throws(() => throwIfException({ exceptionDetails: { exception: { description: rateError.message } } }), /CRAWL_ACCESS/);

  // 风控判定：HTML 风控页要拦，合法 JSON 不能因为正文里出现「安全验证」被误判
  {
    const { checkAccess } = require('./access_cooldown');
    const ok = (body, status = 200) => checkAccess({ status, headers: { get: () => null } }, body);
    ok('{"home_timeline":[{"text":"客服说要安全验证"}]}');
    ok('{"posts":[{"text":"滑动验证码怎么过"}]}');
    assert.throws(() => ok('<html><script>function interceptOrigin(){}<\/script></html>'), /CRAWL_ACCESS/);
    assert.throws(() => ok('<html><title>访问提示 - 雪球</title><body>请求异常已被安全策略拦截</body></html>'), /CRAWL_ACCESS/);
    assert.throws(() => ok('{"a":1}', 403), /CRAWL_ACCESS/);
  }
  const waits = [];
  const paceSandbox = { setTimeout: (fn, ms) => { waits.push(ms); fn(); }, Math };
  await vm.runInNewContext(`(async()=>{${browserPace};for(let i=0;i<11;i++)await requestPace();})()`, paceSandbox);
  assert.equal(waits.length, 11);
  // 2026-12-09: 间隔改为 1.5–3.2s，另有概率插入 3–7s 长停顿（更接近真人翻页）。
  for (let i = 0; i < waits.length; i++) {
    assert(waits[i] >= 1500);
    assert(waits[i] <= 10500);
  }
  assert(new Set(waits).size > 1, 'pacing must be randomized, not a fixed delay');
  const { needsFull, mergePost, entries, dayFiles } = require('./crawl_integrity');
  const dailySource = fs.readFileSync(path.join(__dirname, 'daily.sh'), 'utf8');
  assert(dailySource.includes('crawl_xueqiu_author.js'), 'daily author crawl must use paginated crawler');
  assert(!dailySource.includes('crawl_xueqiu_author_dom.js'), 'daily should not use DOM-only author crawler (undercounts past one page)');
  assert(/node scripts\/crawl_stock_hot\.js/.test(dailySource), 'daily stock crawl must use paginated API crawler');
  assert(!dailySource.includes('crawl_stock_hot_dom.js'), 'daily should not use DOM-only stock crawler (undercounts heavily)');
  assert(!dailySource.includes('SKIP_REPLIES=1'), 'daily must scan replies of hot posts (only hot[], compromise)');
  assert(dailySource.includes('crawl_xueqiu_following.js'), 'daily following crawl must use paginated API crawler');
  assert(!dailySource.includes('crawl_xueqiu_following_dom.js'), 'daily should not use DOM-only following crawler (undercounts heavily)');
  for (const text of ['摘要…', '摘要...', '摘要...全文', '摘要 展开全文', '']) assert(needsFull({ text }));
  assert(needsFull({ text: 'no suffix but flagged', text_truncated: true }));
  assert(!needsFull({ text: '完整正文。' }));
  assert(needsFull({ text: '哎…', text_full: true }), 'ellipsis cannot be waived without detail verification');
  assert(!needsFull({ text: '哎…', text_full: true, text_full_source: 'xueqiu-detail-page', detail_parser_version: 2, literal_ellipsis_verified: true }));
  assert(!needsFull({ text: '', text_full: true, text_full_source: 'xueqiu-detail-page', detail_parser_version: 2, image_only: true, images: [{ url: 'image' }] }));
  assert(needsFull({ text: '原帖已被作者删除', text_full: false, text_unavailable_reason: 'author-deleted' }));
  const saved = { id: '1', text: '此前补全的完整正文。', text_full: true, text_truncated: false };
  assert.equal(mergePost(saved, { id: '1', text: '摘要...', likes: 99 }).text, saved.text);
  assert.equal(mergePost(saved, { id: '1', text: '摘要...', likes: 99 }).likes, 99);
  assert.equal(entries({ posts: [{ text: 'a', replies_hot: [{ text: 'reply...' }] }], hot: [{ text: 'b' }] }).length, 3);
  const os = require('os');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-test-'));
  try {
    fs.mkdirSync(path.join(temp, 'data/following'), { recursive: true });
    fs.mkdirSync(path.join(temp, 'data/weibo/3962719063'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'data/following/2026-12-01.json'), '{}');
    fs.writeFileSync(path.join(temp, 'data/weibo/3962719063/2026-12-01.json'), '{}');
    assert.equal(dayFiles('2026-12-01', temp).length, 2, 'following and weibo included');
    const { audit } = require('./audit_crawl');
    const { AUTHORS, WEIBO } = require('./crawl_integrity');
    const write = (rel, value) => {
      const target = path.join(temp, rel); fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(value));
    };
    const complete = { stop_reason: 'reached-yesterday', posts: [{ id: '1', text: '完整正文。' }] };
    for (const uid of AUTHORS) write(`data/xueqiu/${uid}/2026-12-01.json`, { ...complete, user_id: uid });
    for (const uid of WEIBO) write(`data/weibo/${uid}/2026-12-01.json`, { ...complete, user_id: uid });
    write('data/following/2026-12-01.json', complete);
    for (const ticker of ['SH601872', 'SZ000933']) write(`data/stock_hot/${ticker}_2026-12-01_13-30.json`, { ...complete, ticker });
    assert(audit('2026-12-01', temp).ok);
    write('data/weibo/3962719063/2026-12-01.json', { ...complete, posts: [{ text: '微博未补完...全文' }] });
    assert(!audit('2026-12-01', temp).ok, 'weibo truncation must fail audit');
    write('data/following/2026-12-01.json', { ...complete, posts: [{ id: 'missing', author_id: AUTHORS[1], text: '正文。' }] });
    assert(audit('2026-12-01', temp).issues.some(x => x.startsWith('author-cross-check:')));
    write('data/weibo/3962719063/2026-12-01.json', { ...complete, user_id: '3962719063' });
    write('data/following/2026-12-01.json', { ...complete, stop_reason: 'feed-exhausted', today_total: 1, posts: [] });
    assert(audit('2026-12-01', temp).ok, 'a non-empty exhausted following feed is a valid terminal state');
    write('data/following/2026-12-01.json', { ...complete, stop_reason: 'feed-exhausted', today_total: 0, posts: [] });
    assert(!audit('2026-12-01', temp).ok, 'an exhausted feed with zero today posts is still a gap');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  console.log('PASS: pagination, dates, full text, audits, random 1.5–3.2s pacing (+occasional pause); 403 has no timer; 429 honors Retry-After seconds/date; verified WAF stays separate');
})().catch(error => { console.error(error); process.exitCode = 1; });
