'use strict';
// Discord の「ウェブフック」へメッセージを送る (依存なし)。ウェブフックは、利用者が自分のDiscordのチャンネルで作るURLで、
// 送信元の名前は常に「iGateX」に固定される。ボットのトークンを配布物に入れる必要がない。
const https = require('https');

const URL_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
function validUrl(u) { return URL_RE.test(String(u || '')); }

function sendDiscord(url, text, { username = 'iGateX', timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!validUrl(url)) return reject(new Error('DiscordのウェブフックURLが正しくありません'));
    const body = JSON.stringify({ username, content: String(text).slice(0, 1900), allowed_mentions: { parse: [] } });
    const u = new URL(url);
    const req = https.request({ method: 'POST', hostname: u.hostname, path: u.pathname, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; if (d.length > 2000) d = d.slice(0, 2000); });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve();
        const why = res.statusCode === 404 ? 'ウェブフックが見つかりません (削除された可能性があります)' : res.statusCode === 429 ? '送信が多すぎます。しばらくしてからやり直してください' : `応答 ${res.statusCode}`;
        reject(new Error(`Discordへの送信に失敗: ${why}`));
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Discordの応答がありません (時間切れ)')); });
    req.on('error', reject);
    req.end(body);
  });
}
module.exports = { sendDiscord, validUrl };
