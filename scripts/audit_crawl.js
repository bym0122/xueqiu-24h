#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { ROOT, AUTHORS, WEIBO, dayFiles, entries, needsFull } = require('./crawl_integrity');
function audit(date, root = ROOT) {
  const issues = [], files = [];
  const expected = [
    ...AUTHORS.map(uid => `data/xueqiu/${uid}/${date}.json`),
    ...WEIBO.map(uid => `data/weibo/${uid}/${date}.json`), `data/following/${date}.json`,
  ];
  for (const file of expected) if (!fs.existsSync(path.join(root, file))) issues.push(`missing:${file}`);
  const docs = dayFiles(date, root).map(file => ({ file, rec: JSON.parse(fs.readFileSync(file, 'utf8')) }));
  for (const { file, rec } of docs) {
    const unresolved = entries(rec).filter(needsFull);
    const unavailable = unresolved.filter(p => p.text_unavailable_reason).map(p => ({ url: p.url || p.link, reason: p.text_unavailable_reason }));
    const rel = path.relative(root, file);
    const followingExhausted = rel === `data/following/${date}.json`
      && rec.stop_reason === 'feed-exhausted'
      && Number(rec.today_total || 0) > 0;
    files.push({ file: rel, saved_copies: entries(rec).length, unresolved: unresolved.length, unavailable, stop: rec.stop_reason });
    if (unresolved.length) issues.push(`text:${rel}:${unresolved.length}`);
    if (rec.stop_reason !== 'reached-yesterday' && !followingExhausted) issues.push(`coverage:${rel}:${rec.stop_reason || 'unknown'}`);
  }
  for (const ticker of (process.env.STOCKS || 'SH601872 SZ000933').split(/\s+/).filter(Boolean).map(s => s.split(':')[0])) {
    if (!docs.some(d => d.rec.ticker === ticker)) issues.push(`missing:stock:${ticker}`);
  }
  const observed = docs.filter(d => d.file.includes('/following/')).flatMap(d => d.rec.posts || []);
  const archive = path.join(root, `data/following/${date}.observed.json`);
  if (fs.existsSync(archive)) observed.push(...JSON.parse(fs.readFileSync(archive, 'utf8')).posts);
  for (const uid of AUTHORS) {
    const doc = docs.find(d => d.rec.user_id === uid && d.file.includes('/xueqiu/'));
    const ids = new Set((doc?.rec.posts || []).map(p => String(p.id)));
    const missing = [...new Set(observed.filter(p => String(p.author_id) === uid && !ids.has(String(p.id))).map(p => String(p.id)))];
    if (missing.length) issues.push(`author-cross-check:${uid}:${missing.join(',')}`);
  }
  const tiPath = path.join(root, `data/shipping/ti/${date}.json`);
  let ti = null;
  try { ti = JSON.parse(fs.readFileSync(tiPath, 'utf8')); } catch (e) {}
  return { date, checked_at: new Date().toISOString(), ok: issues.length === 0,
    scope: 'Retained author/stock/high-like text and API date boundaries. Raw following observations are summaries used for reconciliation, not full-text archives. No guarantee of zero platform omissions, images/OCR or all comments.',
    optional_sources: { tankers_international: ti ? { ok: true, record_count: ti.record_count,
      checked_at_bj: ti.runs?.at(-1)?.checked_at_bj, source: ti.source } : { ok: false, note: 'Optional VLCC fixture feed absent or failed; not part of Xueqiu core completeness gate.' } },
    files, issues };
}
module.exports = { audit };
if (require.main === module) {
  const date = process.argv[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('Pass YYYY-MM-DD');
  const report = audit(date);
  if (process.env.CRAWL_FAILURE) {
    report.issues.push(process.env.CRAWL_FAILURE);
    report.ok = false;
  }
  const dir = path.join(ROOT, 'data/quality'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
