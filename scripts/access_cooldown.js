// Persist a platform cooldown so a separate scheduled process cannot immediately retry.
const fs = require('fs');
const path = require('path');
const dir = path.join(process.env.HOME, '.local/share');
const file = platform => path.join(dir, `crawl-${platform}-cooldown.json`);
function assertReady(platform) {
  const p = file(platform);
  if (!fs.existsSync(p)) return;
  const value = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (Date.now() < value.until) throw new Error(`${platform} cooling down until ${new Date(value.until).toISOString()}`);
}
function recordBlock(platform, message) {
  if (!/WAF|403|429|BLOCKED|ACCESS_BLOCKED/i.test(String(message))) return false;
  // A plain forbidden response is not proof of a WAF challenge.
  const minutes = /403/.test(String(message)) && !/WAF|验证/.test(String(message)) ? 5 : 30;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file(platform), JSON.stringify({ observed_at: Date.now(), until: Date.now() + minutes * 60000, reason: String(message).slice(0, 120), minutes }));
  return true;
}
module.exports = { assertReady, recordBlock };
