'use strict';
// 依存なしの最小限のメール送信 (SMTP)。465番は最初から暗号化、587番などは STARTTLS で暗号化してから認証する。
// 暗号化できない相手には、パスワードを送らない(自分のPC宛のテスト用サーバーは除く)。
const net = require('net');
const tls = require('tls');

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function encHeader(s) { return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`; }
function addr(s) { const m = /<([^>]+)>/.exec(s); return (m ? m[1] : s).trim(); }
function wrap76(s) { return s.replace(/(.{76})/g, '$1\r\n'); }

function buildMessage({ from, to, subject, text, date = new Date() }) {
  const body = wrap76(b64(String(text).replace(/\r?\n/g, '\r\n')));
  return [`From: ${from}`, `To: ${to}`, `Subject: ${encHeader(subject)}`, `Date: ${date.toUTCString()}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body, ''].join('\r\n');
}

// SMTPの1接続。応答(複数行対応)を1つずつ待つ小さな状態機械
function sendMail(opt) {
  const { host, port = 465, user, pass, from, to, subject, text, timeoutMs = 20000 } = opt;
  const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
  return new Promise((resolve, reject) => {
    let sock = null, buf = '', waiter = null, finished = false;
    const done = (err) => {
      if (finished) return; finished = true; clearTimeout(timer);
      try { sock && sock.destroy(); } catch { /* ignore */ }
      err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve();
    };
    const timer = setTimeout(() => done(new Error('メールサーバーの応答がありません (時間切れ)')), timeoutMs);
    const attach = (s) => {
      sock = s; s.setEncoding('utf8');
      s.on('data', (d) => { buf += d; flush(); });
      s.on('error', (e) => done(e)); s.on('close', () => done(new Error('メールサーバーとの接続が切れました')));
    };
    const flush = () => {
      if (!waiter) return;
      const lines = buf.split('\r\n'); if (lines.length < 2) return;
      let end = -1;
      for (let i = 0; i < lines.length - 1; i++) if (/^\d{3} /.test(lines[i])) { end = i; break; }
      if (end < 0) return;
      const resp = lines.slice(0, end + 1); buf = lines.slice(end + 1).join('\r\n');
      const w = waiter; waiter = null; w({ code: +resp[end].slice(0, 3), lines: resp });
    };
    const reply = () => new Promise((r) => { waiter = r; flush(); });
    const cmd = async (line, ok) => {
      sock.write(line + '\r\n'); const r = await reply();
      if (!ok.includes(r.code)) throw new Error(`メールサーバーの応答: ${r.lines.join(' / ').slice(0, 200)}`);
      return r;
    };
    (async () => {
      const connect = port === 465
        ? () => new Promise((res, rej) => { const s = tls.connect({ host, port, servername: host }, () => res(s)); s.once('error', rej); })
        : () => new Promise((res, rej) => { const s = net.connect({ host, port }, () => res(s)); s.once('error', rej); });
      attach(await connect());
      let r = await reply(); if (r.code !== 220) throw new Error(`メールサーバーの応答: ${r.lines.join(' ').slice(0, 200)}`);
      r = await cmd('EHLO igatex.local', [250]);
      if (port !== 465) {
        if (r.lines.some((l) => /STARTTLS/i.test(l))) {
          await cmd('STARTTLS', [220]);
          const plain = sock; plain.removeAllListeners('data'); plain.removeAllListeners('close'); plain.removeAllListeners('error');
          const secure = await new Promise((res, rej) => { const s = tls.connect({ socket: plain, servername: host }, () => res(s)); s.once('error', rej); });
          buf = ''; attach(secure);
          r = await cmd('EHLO igatex.local', [250]);
        } else if (user && !local) throw new Error('このメールサーバーは暗号化(STARTTLS)に対応していないため、パスワードを送りません');
      }
      if (user) await cmd(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, [235]);
      await cmd(`MAIL FROM:<${addr(from)}>`, [250]);
      await cmd(`RCPT TO:<${addr(to)}>`, [250, 251]);
      await cmd('DATA', [354]);
      sock.write(buildMessage({ from, to, subject, text }).replace(/^\./gm, '..') + '\r\n.\r\n');
      r = await reply(); if (r.code !== 250) throw new Error(`メールサーバーの応答: ${r.lines.join(' ').slice(0, 200)}`);
      try { sock.write('QUIT\r\n'); } catch { /* ignore */ }
      done();
    })().catch(done);
  });
}
module.exports = { sendMail, buildMessage };
