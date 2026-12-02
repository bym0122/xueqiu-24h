#!/usr/bin/env node
// Cross-channel reconciliation does not prove timeline completeness.
const fs = require('fs');
const path = require('path');
const { ROOT, AUTHORS, mergePost } = require('./crawl_integrity');
const date = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('Pass YYYY-MM-DD');
const day = Date.parse(`${date}T00:00:00+08:00`);
const observations = [];
for (const suffix of ['.json', '.observed.json']) {
  const file = path.join(ROOT, 'data/following', date + suffix);
  if (fs.existsSync(file)) observations.push(...(JSON.parse(fs.readFileSync(file, 'utf8')).posts || []));
}
for (const uid of AUTHORS) {
  const file = path.join(ROOT, 'data/xueqiu', uid, `${date}.json`);
  if (!fs.existsSync(file)) continue;
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byId = new Map((rec.posts || []).map(p => [String(p.id), p]));
  let added = 0;
  for (const p of observations) {
    const ms = Date.parse(p.created_at);
    if (String(p.author_id) !== uid || !(ms >= day && ms < day + 86400000)) continue;
    const old = byId.get(String(p.id));
    if (!old) added++;
    byId.set(String(p.id), mergePost(old, {
      ...p, likes: p.like_count, comments: p.reply_count, retweets: p.retweet_count,
      recovered_from: old?.recovered_from || 'following-cross-check',
    }));
  }
  rec.posts = [...byId.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  rec.post_count = rec.posts.length;
  rec.cross_check = { at: new Date().toISOString(), observed: observations.length, added };
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
  console.log(JSON.stringify({ uid, added, total: rec.post_count }));
}
