#!/data/data/com.termux/files/usr/bin/bash
# 每日抓取：雪球作者 → 个股 → 关注流 → 雪球全文 → 微博及全文 → TI → 汇总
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
trap 'CRAWL_FAILURE="${failure:-}" node scripts/audit_crawl.js "$DATE" >/dev/null 2>&1 || true' EXIT

echo "=== 1/6 三作者雪球（$DATE）==="
# 用登录页内分页器：像真人翻页一样按页取（带 1.5–3.2s 节奏），遇风控立即停并冷却。
# 2026-12-24 实测纯 DOM 滚动只加载约 21 条、会漏当天第2页帖子；分页器能翻过置顶老帖取全。
node scripts/crawl_xueqiu_author.js 9493911686 1910783512 8790885129 || exit 1
# 组合历史接口不再放进每日默认流程；它会额外制造接口请求，需单独按需核对。
sleep 2

echo "=== 2/6 个股讨论 ==="
# 接口版 page 翻页到出现昨天才停（2026-12-24 实测：DOM 各仅 10 条，接口版 94/111 条）。
# 回复折中口径：只对 hot[]（点赞>10）的高赞帖扫回复（含楼中楼、只留点赞>10），不逐帖扫普通帖，
# 兼顾覆盖与请求量（2026-12-24 用户选择）。不做全量帖回复扫描。
node scripts/crawl_stock_hot.js $STOCKS || exit 1
node scripts/recover_stock_hot_snapshots.js "$DATE" || fail=1
sleep 2

echo "=== 3/6 关注流高赞 ==="
# A non-boundary stop still leaves usable observations. Do not abort before
# reconciliation/full-text repair: that used to turn one warning into three gaps.
# 接口版用 max_id 游标一路翻到昨天才停（2026-12-24 实测：DOM 只拿 10 条，接口版当天 855 条/高赞 300 条）。
node scripts/crawl_xueqiu_following.js || fail=1
node scripts/reconcile_authors.js "$DATE" || fail=1
sleep 2

echo "=== 4/6 补全雪球正文 ==="
node scripts/fill_full_text.js --date="$DATE" --platform=xueqiu || fail=1

echo "=== 5/6 微博时间线与正文 ==="
# 先完成雪球。浏览器失联时不再复用卡死的页面；仍执行独立的 TI 和验收。
wb=0
timeout -k 5s 15m node scripts/crawl_weibo_today.js 3962719063 4044309290 || wb=$?
if [ "$wb" = 0 ]; then
  timeout -k 5s 10m node scripts/fill_full_text.js --date="$DATE" --platform=weibo || wb=$?
fi
if [ "$wb" != 0 ]; then
  failure="weibo:exit-$wb"
  echo "⚠️ $failure，保留已抓数据，继续 TI 和验收" >&2
  fail=1
fi

echo "=== 6/6 Tankers International VLCC fixtures（可选公开源）==="
# Optional industry source: record its failure explicitly without causing a
# second full Xueqiu crawl; the core author-crawl completeness gate stays separate.
python3 scripts/crawl_ti_fixtures.py "$DATE" || echo "⚠️ TI公开Fixture接口未成功；本轮油运成交数据未知"

echo "=== 汇总 ==="
CRAWL_FAILURE="${failure:-}" node scripts/audit_crawl.js "$DATE" || fail=1

echo
[ "$fail" = "0" ] && echo "✅ 已保存正文及页面日期边界验收通过（$DATE；不等于平台零遗漏）" || echo "⚠️ 验收未通过，不得报告全部抓全；详见 data/quality/$DATE.json"
if [ "$wb" = 2 ]; then exit 2; fi
exit $fail
