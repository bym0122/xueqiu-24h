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

echo "=== 1/5 三作者雪球（$DATE）==="
node scripts/crawl_xueqiu_author.js 9493911686 1910783512 8790885129 || fail=1
sleep 2

echo "=== 2/5 个股讨论 ==="
node scripts/crawl_stock_hot.js $STOCKS || fail=1
node scripts/recover_stock_hot_snapshots.js "$DATE" || fail=1
sleep 2

echo "=== 3/5 三作者微博 ==="
node scripts/crawl_weibo_today.js 3962719063 4044309290 || fail=1
sleep 2

echo "=== 4/5 关注流高赞 ==="
node scripts/crawl_xueqiu_following.js || fail=1
sleep 2

echo "=== 5/5 补全正文（列表接口只给 ~150 字摘要）==="
node scripts/fill_full_text.js --date="$DATE" || fail=1

echo "=== 汇总 ==="
node -e '
const fs=require("fs");
const date=process.argv[1];
const trunc=(s)=>/…$|\.\.\.$/.test(String(s||"").trim());
let bad=0;
for(const uid of ["9493911686","1910783512","8790885129"]){
  const p=`data/xueqiu/${uid}/${date}.json`;
  if(!fs.existsSync(p)){console.log("雪球",uid,"无文件");continue;}
  const d=JSON.parse(fs.readFileSync(p,"utf8"));
  const t=(d.posts||[]).filter(x=>trunc(x.text)).length;
  if(t)bad++;
  console.log(`雪球 ${uid}: ${d.post_count} 条, 仍截断 ${t}`);
}
for(const uid of ["3962719063","4044309290"]){
  const p=`data/weibo/${uid}/${date}.json`;
  if(!fs.existsSync(p))continue;
  const d=JSON.parse(fs.readFileSync(p,"utf8"));
  console.log(`微博 ${uid}: ${d.post_count} 条`);
}
for(const f of fs.readdirSync("data/stock_hot").filter(x=>x.includes(date))){
  const d=JSON.parse(fs.readFileSync("data/stock_hot/"+f,"utf8"));
  const t=(d.hot||[]).filter(x=>trunc(x.text)).length;
  if(t)bad++;
  console.log(`${d.name}: 讨论 ${d.today_total} / 高赞 ${d.hot_count}, 仍截断 ${t}`);
}
const fp=`data/following/${date}.json`;
if(fs.existsSync(fp)){const d=JSON.parse(fs.readFileSync(fp,"utf8"));console.log(`关注流: 今日 ${d.today_total} 条 / 高赞 ${d.hot_total} 条`);}
console.log(bad?"⚠️ 还有文件存在截断正文，检查 fill_full_text 输出":"✅ 全部正文已完整（无 … 截断）");
' "$DATE"

echo
[ "$fail" = "0" ] && echo "✅ 抓取+补全完成（$DATE）" || echo "⚠️ 有步骤失败，看上面日志"
exit $fail
