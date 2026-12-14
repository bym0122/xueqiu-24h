#!/data/data/com.termux/files/usr/bin/bash
# 每日抓取一键版：三作者(雪球+微博) → 个股 → 关注流 → **补全全文** → 汇总
# 用法: scripts/daily.sh [YYYY-MM-DD]      # 默认今天（北京日期）
# 说明: 只负责抓+补全+落盘，不 commit/push（那一步留给调用方决定）。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
DATE="${1:-$(TZ=Asia/Shanghai date +%F)}"
MIN_LIKE="${MIN_LIKE:-10}"
STOCKS="${STOCKS:-SH601872:招商轮船 SZ000933:神火股份}"
fail=0
node scripts/test_crawl_regressions.js || exit 1
# Stop on crawl failure (especially a risk-control response); never hammer the next target.
trap 'node scripts/audit_crawl.js "$DATE" >/dev/null 2>&1 || true' EXIT

echo "=== 1/5 三作者雪球（$DATE）==="
node scripts/crawl_xueqiu_author.js 9493911686 1910783512 8790885129 || exit 1
node scripts/crawl_cube.js "$DATE" || exit 1
sleep 2

echo "=== 2/5 个股讨论 ==="
node scripts/crawl_stock_hot.js $STOCKS || exit 1
node scripts/recover_stock_hot_snapshots.js "$DATE" || fail=1
sleep 2

echo "=== 3/5 三作者微博 ==="
node scripts/crawl_weibo_today.js 3962719063 4044309290 || exit 1
sleep 2

echo "=== 4/5 关注流高赞 ==="
# A non-boundary stop still leaves usable observations. Do not abort before
# reconciliation/full-text repair: that used to turn one warning into three gaps.
# 接口被阿里云 WAF 拦时（关注流是重点保护接口），退回 DOM 版：读页面里已渲染的帖子。
if node scripts/crawl_xueqiu_following.js; then
  :
else
  echo "⚠️ 接口版关注流失败，改用 DOM 后备（不再重试接口）"
  node scripts/crawl_xueqiu_following_dom.js --rounds=12 || fail=1
fi
node scripts/reconcile_authors.js "$DATE" || fail=1
sleep 2

echo "=== 5/5 补全正文（列表接口只给 ~150 字摘要）==="
node scripts/fill_full_text.js --date="$DATE" || fail=1

echo "=== 6/6 Tankers International VLCC fixtures（可选公开源）==="
# Optional industry source: record its failure explicitly without causing a
# second full Xueqiu crawl; the core author-crawl completeness gate stays separate.
python3 scripts/crawl_ti_fixtures.py "$DATE" || echo "⚠️ TI公开Fixture接口未成功；本轮油运成交数据未知"

echo "=== 汇总 ==="
node scripts/audit_crawl.js "$DATE" || fail=1

echo
[ "$fail" = "0" ] && echo "✅ 已保存正文及接口日期边界验收通过（$DATE；不等于平台零遗漏）" || echo "⚠️ 验收未通过，不得报告全部抓全；详见 data/quality/$DATE.json"
exit $fail
