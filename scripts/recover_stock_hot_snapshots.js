#!/usr/bin/env node
// Offline recovery only: retain snapshot timestamps; do not invent full-day totals.
const fs = require('fs');
const path = require('path');
const dir = path.resolve(__dirname, '../data/stock_hot');
const date = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('Pass YYYY-MM-DD');
for (const ticker of ['SH601872', 'SZ000933']) {
  const files = fs.readdirSync(dir).filter(f => f.startsWith(`${ticker}_${date}_`)).sort();
  if (files.length < 2) continue;
  const latest = files.pop();
  const dest = path.join(dir, latest);
  const rec = JSON.parse(fs.readFileSync(dest, 'utf8'));
  const known = new Set(rec.hot.map(p => p.link));
  const missing = new Map();
  for (const file of files) {
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const post of snapshot.hot || []) {
      if (!known.has(post.link)) missing.set(post.link, {
        ...post, recovered_from_snapshot: file,
        observation_note: '正文、点赞及回复来自此前快照，未在本轮重新验证；不代表晚间点赞数或帖子仍可访问',
      });
    }
  }
  if (!missing.size) continue;
  rec.current_run_hot_count = rec.current_run_hot_count ?? rec.hot_count;
  rec.hot.push(...missing.values());
  rec.hot.sort((a, b) => b.like - a.like);
  rec.hot_count = rec.hot.length;
  rec.recovered_hot_count = rec.hot.filter(p => p.recovered_from_snapshot).length;
  rec.coverage = 'incomplete-snapshot-recovery';
  rec.note = 'today_total 仅为原始本轮接口抓到的讨论数，不是全天完整总数；hot 含此前快照补回帖，旧快照赞数未更新。原始 stop_reason 保留供审计。';
  fs.writeFileSync(dest, JSON.stringify(rec, null, 2));
  console.log(JSON.stringify({ file: latest, added: missing.size, hot_count: rec.hot_count, today_total: rec.today_total, coverage: rec.coverage }));
}
