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
const template = { DAY_START: dayStart, ticker: 'SH601872' };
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
  console.log('PASS: short pages continue, repeated pages stop, empty pages stop, Beijing date boundaries and unpadded dates');
})().catch(error => { console.error(error); process.exitCode = 1; });
