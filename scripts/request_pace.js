// Conservative serial pacing, shared by API pagination and detail repair.
// Random spacing reduces bursts; it is NOT a way to bypass access controls.
//
// 2026-12-09: 拉长基础间隔并加入偶发长停顿，让分页节奏更接近真人浏览。
// 目的只是减少"机器连发"的特征，不是绕过风控；被拦时仍然必须遵守冷却。
async function requestPace() {
  // 基础 1.5–3.2s
  let ms = 1500 + Math.floor(Math.random() * 1700);
  // 12% 概率插入一次 3–7s 的走神
  if (Math.random() < 0.12) ms += 3000 + Math.floor(Math.random() * 4000);
  await new Promise(resolve => setTimeout(resolve, ms));
}
module.exports = { requestPace, browserPace: requestPace.toString() };
