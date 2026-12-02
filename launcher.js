'use strict';
// iGateX アプリ版: 内部で igatex.js (今までと同じサーバー) を別プロセスとして動かし、準備ができるのを待ち、終了時はきれいに止める。
// Electron に依存しない部分だけをここに置く (Node 単体でテストできるように)。
const { spawn } = require('child_process');
const http = require('http');

function startServer({ execPath, script, args = [], env = {}, cwd }) {
  const child = spawn(execPath, [script, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let tail = '';
  const keep = (d) => { tail = (tail + d.toString('utf8')).slice(-2000); };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  const exited = new Promise((resolve) => { child.on('exit', (code) => resolve(code)); child.on('error', (e) => { keep('\n' + e.message); resolve(-1); }); });
  return { child, exited, tail: () => tail };
}

function httpOnce(port, method, path, headers) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path, method, headers, timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('timeout', () => { r.destroy(); resolve(0); }); r.on('error', () => resolve(0)); r.end();
  });
}

// サーバーが応答するまで待つ。先にサーバーが終了したら、その終了コードで失敗を返す
async function waitReady(port, srv, timeoutMs = 20000) {
  let done = false; let code = null;
  srv.exited.then((c) => { done = true; code = c; });
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (done) return { ok: false, reason: `サーバーが終了しました (コード ${code})` };
    const s = await httpOnce(port, 'GET', '/api/state');
    if (s > 0 && s < 500) return { ok: true };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, reason: '起動を待ちましたが応答がありません' };
}

// 終了: まずサーバー自身に「保存してTNCを止めて終了」を頼み(Windowsでも確実)、だめなら強制終了
async function stopServer(srv, port, waitMs = 3000) {
  let done = false; srv.exited.then(() => { done = true; });
  await httpOnce(port, 'POST', '/api/shutdown', { 'X-Igate-Shutdown': '1' });
  const t0 = Date.now();
  while (!done && Date.now() - t0 < waitMs) await new Promise((r) => setTimeout(r, 100));
  if (!done) { try { srv.child.kill(); } catch { /* ignore */ } }
  return done;
}

module.exports = { startServer, waitReady, stopServer };
