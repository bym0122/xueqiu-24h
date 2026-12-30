// Runs in the logged-in browser; fetchPage is injected for pacing/access checks.
async function collectWeiboReplies(posts, fetchPage, clean, toIso, options = {}) {
  const { minLike = 10, pagesPerPost = 3, threadsPerPost = 3, budget = 40 } = options;
  let requests = 0, halted = null;
  const results = {};
  async function load(url) {
    requests++;
    try { return await fetchPage(url); }
    catch (e) {
      // Preserve already obtained author posts/comments, but stop contacting Weibo.
      if (/CRAWL_ACCESS |WEIBO_STOP /.test(String(e))) halted = String(e).replace(/^Error: /, '');
      throw e;
    }
  }
  const cursor = d => String(d?.max_id_str ?? d?.max_id ?? '0');
  for (const post of [...posts].sort((a, b) => (b.comments ?? 0) - (a.comments ?? 0))) {
    const kept = new Map(), roots = new Map(), scanned = new Set(), gaps = new Set();
    let pages = 0, threads = 0, total = null, stop = 'no-comments';
    function record(row, parent = null) {
      const id = String(row?.idstr ?? row?.id ?? '');
      if (!id) return;
      scanned.add(id);
      if (Number(row.like_count) > minLike) {
        const text = clean(row.text_raw ?? row.raw_text ?? row.text);
        const pics = [row.pic, ...(Array.isArray(row.pics) ? row.pics : [])]
          .map(p => p?.large?.url || p?.url).filter(Boolean);
        kept.set(id, { id, user: row.user?.screen_name ?? null,
          user_id: row.user?.idstr ?? (row.user?.id != null ? String(row.user.id) : null),
          created_at: toIso(row.created_at), like: Number(row.like_count), text, pics,
          is_child: parent !== null, parent_id: parent,
          text_truncated: !!row.isLongText || /(?:…|\.{3}|展开全文|查看全文)\s*$/.test(text) });
      }
      if (!parent) {
        const children = Array.isArray(row.comments) ? row.comments : [];
        for (const child of children) record(child, id);
        if (Number(row.total_number) > new Set(children.map(c => String(c.idstr ?? c.id))).size || cursor(row) !== '0') {
          roots.set(id, { id, total: Number(row.total_number) || 0, inline: children.map(c => String(c.idstr ?? c.id)) });
        }
      }
    }
    if (halted) stop = 'access-stopped';
    else if (post.comments !== 0) {
      let next = '0', type = '0'; const seen = new Set();
      while (pages < pagesPerPost && requests < budget) {
        try {
          const j = await load(`/comments/hotflow?id=${post.id}&mid=${post.id}&max_id_type=${type}` + (next === '0' ? '' : `&max_id=${next}`));
          const d = j?.data;
          if (j?.ok !== 1 || !Array.isArray(d?.data)) { stop = 'api-unavailable'; break; }
          pages++; total = d.total_number ?? total;
          for (const row of d.data) record(row);
          next = cursor(d); type = String(d.max_id_type ?? 0);
          if (next === '0' || next === '') { stop = 'cursor-exhausted'; break; }
          const key = `${type}:${next}`;
          if (seen.has(key)) { stop = 'cursor-repeated'; break; }
          seen.add(key);
          stop = 'page-limit';
        } catch (e) { stop = halted ? 'access-stopped' : 'request-error'; break; }
      }
      if (requests >= budget && (!pages || stop === 'page-limit' && pages < pagesPerPost)) stop = 'request-budget';
      // A high-like child can be under a low-like top-level comment.
      for (const root of [...roots.values()].sort((a, b) => b.total - a.total)) {
        if (halted || requests >= budget || threads >= threadsPerPost) { gaps.add(halted ? 'access-stopped' : requests >= budget ? 'request-budget' : 'thread-limit'); break; }
        threads++;
        try {
          const j = await load(`/comments/hotFlowChild?cid=${root.id}&max_id=0&max_id_type=0`);
          const d = j?.data, rows = Array.isArray(d) ? d : d?.data;
          if (j?.ok !== 1 || !Array.isArray(rows)) { gaps.add('child-api-unavailable'); continue; }
          for (const row of rows) record(row, root.id);
          if (cursor(d) !== '0' || new Set([...root.inline, ...rows.map(c => String(c.idstr ?? c.id))]).size < root.total) gaps.add('child-page-limit');
        } catch (e) { gaps.add(halted ? 'access-stopped' : 'child-request-error'); }
      }
    }
    results[post.id] = { replies_hot: [...kept.values()].sort((a, b) => b.like - a.like),
      replies_scanned: scanned.size, replies_pages: pages, replies_threads: threads,
      replies_total: total, replies_stop: stop, replies_child_gaps: [...gaps], replies_checked_at: new Date().toISOString() };
  }
  return { results, halted, requests };
}

function mergeWeiboReplies(prior, latest) {
  const byId = new Map((prior || []).map(p => [p.id, p]));
  for (const p of latest || []) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => b.like - a.like);
}

module.exports = { collectWeiboReplies, mergeWeiboReplies };
