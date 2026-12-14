// 斯托伯的天空：德州-扑克，雪球模拟调仓；历史接口每批只列变动项。
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const symbol = 'ZH3242899', source = `https://xueqiu.com/p/${symbol}`;
const bj = ms => new Date(ms + 28800000).toISOString().slice(0,19).replace('T',' ');
const date = process.argv[2] || bj(Date.now()).slice(0,10);
const cdp = (...args) => execFileSync('xq-cdp',args,{encoding:'utf8',timeout:25000});

async function run() {
  if (date !== bj(Date.now()).slice(0,10)) throw Error('仅检查北京当日');
  cdp('nav',source);
  await delay(2200);
  const batches = new Map();
  let latest;
  for (let page=1; ; page++) {
    const result = JSON.parse(cdp('eval',`fetch('/cubes/rebalancing/history.json?cube_symbol=${symbol}&count=20&page=${page}',{cache:'no-store'}).then(r=>r.json()).then(d=>({page:d.page,max:d.maxPage,rows:d.list.map(x=>({id:x.id,cube:x.cube_id,time:x.created_at,status:x.status,category:x.category,changes:x.rebalancing_histories?.map(h=>({name:h.stock_name,symbol:h.stock_symbol,before_pct:h.prev_weight_adjusted??(h.prev_volume===0?0:null),after_pct:h.weight,price:h.price,active:h.proactive}))}))}))`));
    if (+result.page!==page || !result.rows.length || !(result.max>=page)) throw Error('历史页不完整');
    let older=false;
    for (const x of result.rows) {
      if (x.cube!==3276948 || !x.id || !Number.isFinite(x.time)) throw Error('组合或时间不匹配');
      x.time=bj(x.time);
      latest ??= x.time;
      if (x.time.slice(0,10)<date) { older=true; break; }
      if (!x.time.startsWith(date) || !x.status || (x.status==='success' && !x.changes?.length)) throw Error('调仓数据异常');
      batches.set(x.id,x);
    }
    if (older || page>=result.max) break;
    await delay(1200);
  }
  const dir=`data/cubes/${symbol}`, file=`${dir}/${date}.json`;
  fs.mkdirSync(dir,{recursive:true});
  if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file)).batches.some(x=>!batches.has(x.id))) throw Error('已记录批次缺失，保留旧快照');
  const data={symbol,source,author:'斯托伯的天空',name:'德州-扑克',simulation:true,date,checked_bj:bj(Date.now()),latest_bj:latest,batches:[...batches.values()].reverse()};
  fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2)+'\n');
  fs.renameSync(file+'.tmp',file);
  console.log(JSON.stringify(data));
}
run().catch(e=>{console.error('组合检查失败，调仓未知：',e.message);process.exitCode=1});
