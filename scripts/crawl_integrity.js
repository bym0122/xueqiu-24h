// Shared integrity rules. Absence of an ellipsis is not proof of full coverage.
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const AUTHORS = ['9493911686', '1910783512', '8790885129'];
const WEIBO = ['3962719063', '4044309290'];
const isTruncated = text => /(?:\.{3}|…|(?:展开)?全文(?:收起)?)[\s\u200b]*$/.test(String(text || '').trim());
function needsFull(p) {
  if (p.text_unavailable_reason) return true;
  if (p.text_full_source === 'xueqiu-detail-page' && p.detail_parser_version !== 2) return true;
  if (p.text_full && p.image_only && Array.isArray(p.images) && p.images.length) return false;
  const verifiedPunctuation = p.text_full === true && p.literal_ellipsis_verified === true
    && p.detail_parser_version === 2 && p.text_full_source === 'xueqiu-detail-page'
    && /(?:…|\.{3})$/.test(String(p.text || '').trim());
  return !String(p.text || '').trim() || (isTruncated(p.text) && !verifiedPunctuation)
    || (p.text_truncated === true && p.text_full !== true);
}
function mergePost(old, fresh) {
  if (!old) return fresh;
  const merged = { ...old, ...fresh };
  if ((old.text_full && !fresh.text_full) || (!needsFull(old) && needsFull(fresh))) {
    for (const k of ['text', 'text_full', 'text_truncated', 'text_full_source', 'text_filled_at', 'literal_ellipsis_verified', 'detail_parser_version', 'images', 'image_only', 'text_unavailable_reason']) {
      if (Object.hasOwn(old, k)) merged[k] = old[k]; else delete merged[k];
    }
  } else if (needsFull(fresh)) {
    merged.text_full = false;
  }
  return merged;
}
function dayFiles(date, root = ROOT) {
  const files = [];
  for (const [type, ids] of [['xueqiu', AUTHORS], ['weibo', WEIBO]]) {
    for (const uid of ids) files.push(path.join(root, 'data', type, uid, `${date}.json`));
  }
  files.push(path.join(root, 'data/following', `${date}.json`));
  const dir = path.join(root, 'data/stock_hot');
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (f.endsWith('.json') && f.includes(date)) files.push(path.join(dir, f));
  return files.filter(f => fs.existsSync(f));
}
function entries(rec) {
  const result = [];
  const walk = list => {
    for (const p of list || []) {
      result.push(p);
      // Replies have no dependable detail URL: audit them but never replace with parent text.
      walk(p.replies_hot);
    }
  };
  walk(rec.posts); walk(rec.hot);
  return result;
}
const postKey = p => {
  const url = p.url || p.link;
  return url || (p.id ? `id:${p.id}` : null);
};
module.exports = { ROOT, AUTHORS, WEIBO, isTruncated, needsFull, mergePost, dayFiles, entries, postKey };
