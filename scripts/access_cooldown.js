// Forbidden is not a timer. Rate limits follow the actual Retry-After header.
const fs = require('fs');
const path = require('path');
const dir = path.join(process.env.HOME, '.local/share');
const file = platform => path.join(dir, `crawl-${platform}-cooldown.json`);
function checkAccess(response, body) {
  const text = body || '';
  // 风控页是 HTML；正常业务响应是 JSON。帖子正文里可能出现「安全验证」这类词，
  // 若对 JSON 也做关键词匹配会误判成 WAF（2026-12-09 实测踩过：130KB 合法 JSON 被当风控）。
  const looksJson = /^\s*[\{\[]/.test(text);
  // 雪球 2026-12-24 新版拦截页不再总是出现「安全验证」，而是显示
  // 「访问提示 / 请求异常已被安全策略拦截」。漏掉它会让外层把 WAF
  // 当普通抓取缺口，并在 2 秒后重跑整轮。
  const waf = !looksJson && /interceptOrigin|aliyun_waf|滑动验证|安全验证|访问提示|请求异常已被安全策略拦截/.test(text);
  if (!waf && response.status !== 403 && response.status !== 429) return;
  throw new Error('CRAWL_ACCESS ' + JSON.stringify({
    status: response.status, kind: waf ? 'waf' : response.status === 429 ? 'rate-limit' : 'forbidden',
    retryAfter: response.headers?.get?.('Retry-After') ?? null, observedAt: Date.now(),
  }));
}
function throwIfException(result) {
  const exception = result?.exceptionDetails;
  if (exception) throw new Error(exception.exception?.description || exception.text || 'Browser evaluation failed');
}
function retryAfterUntil(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) {
    const until = base + Number(raw) * 1000;
    return Number.isFinite(until) && until <= 8640000000000000 ? until : null;
  }
  // HTTP-date, not a number or an arbitrary numeric string interpreted as a date.
  const date = /[A-Za-z]/.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(date) ? date : null;
}
function decision(failure, now = Date.now()) {
  if (typeof failure === 'string') {
    const start = failure.indexOf('CRAWL_ACCESS ');
    if (start >= 0) {
      try { failure = JSON.parse(failure.slice(start + 13).split(/\r?\n/)[0]); } catch (_) { /* use legacy classification */ }
    }
  }
  if (typeof failure === 'string') {
    if (/WAF|验证|访问提示|安全策略拦截/.test(failure)) failure = { kind: 'waf' };
    else if (/429/.test(failure)) failure = { status: 429 };
    else return null; // Includes plain 403: do not freeze the platform.
  }
  if (!failure || typeof failure !== 'object') return null;
  // 雪球拦截页明确提示可能需要数小时自动解封。2026-12-24 实测 20 分钟后
  // 仍被拦，因此使用 2 小时保护窗，宁可漏一轮也不连续撞站点。
  if (failure.kind === 'waf') return { kind: 'waf', until: now + 7200000, source: 'verified-challenge-2h-policy' };
  if (Number(failure.status) !== 429) return null;
  const base = Number.isFinite(failure.observedAt) ? failure.observedAt : now;
  const specified = retryAfterUntil(failure.retryAfter, base);
  return { kind: 'rate-limit', until: Math.max(now, specified ?? (base + 120000)),
    source: specified === null ? 'local-fallback-120s-no-valid-header' : 'server-retry-after',
    retry_after: failure.retryAfter ?? null };
}
function assertReady(platform) {
  const p = file(platform);
  if (!fs.existsSync(p)) return;
  const value = JSON.parse(fs.readFileSync(p, 'utf8'));
  // Ignore obsolete plain-403 timers written by earlier versions.
  if (value.kind !== 'waf' && /403/.test(value.reason || '') && !/WAF|验证/.test(value.reason || '')) return;
  if (Date.now() < value.until) throw new Error(`${platform} cooling down until ${new Date(value.until).toISOString()}`);
}
function recordBlock(platform, message) {
  const policy = decision(message);
  if (!policy) return false;
  fs.mkdirSync(dir, { recursive: true });
  const target = file(platform);
  const previous = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : null;
  if (previous?.until > policy.until && ['waf', 'rate-limit'].includes(previous.kind)) return true;
  fs.writeFileSync(target, JSON.stringify({ observed_at: Date.now(), ...policy }));
  const seconds = Math.max(0, Math.ceil((policy.until - Date.now()) / 1000));
  console.error(`[${platform}] wait ${seconds}s; ${policy.source}${policy.retry_after == null ? '' : '; Retry-After=' + policy.retry_after}`);
  return true;
}
module.exports = { checkAccess, assertReady, recordBlock, decision, retryAfterUntil, throwIfException, browserAccess: checkAccess.toString() };
