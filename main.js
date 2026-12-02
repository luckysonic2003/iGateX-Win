'use strict';
// iGateX (アプリ版): ブラウザを使わず、専用のウィンドウで開く。ウィンドウを閉じるとアプリも終了する。
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('path');
const { startServer, waitReady, stopServer } = require('./launcher');

const PORT = 8082;
let srv = null, win = null, quitting = false;

if (!app.requestSingleInstanceLock()) { app.quit(); } else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(boot);
}

async function boot() {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null); // Macは標準メニュー(コピー・貼り付け・終了)を残す
  // 中身は、今までと同じ igatex.js。Electron 自身を Node として使うので、Node.js のインストールは不要
  srv = startServer({
    execPath: process.execPath, script: path.join(__dirname, 'igatex.js'), cwd: __dirname,
    args: ['--port', String(PORT), '--app', '--keep-awake', '--no-open'], env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  const r = await waitReady(PORT, srv);
  if (!r.ok) {
    dialog.showErrorBox('iGateX を起動できません', `${r.reason}\n\n${srv.tail().trim().slice(-800)}`);
    quitting = true; try { srv.child.kill(); } catch { /* ignore */ } app.exit(1); return;
  }
  win = new BrowserWindow({ width: 1180, height: 820, minWidth: 360, minHeight: 480, title: 'iGateX', backgroundColor: '#0a1216', autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`http://localhost:${PORT}`) && !url.startsWith(`http://127.0.0.1:${PORT}`)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  // 音声(ソフトモデム)の入力: 自分自身のページ(localhost)にだけ、マイクの使用を許す
  const okOrigin = (u) => /^http:\/\/(localhost|127\.0\.0\.1):/.test(String(u || ''));
  win.webContents.session.setPermissionRequestHandler((wc, perm, cb, details) => cb(perm === 'media' && okOrigin(details && details.requestingUrl || wc.getURL())));
  win.webContents.session.setPermissionCheckHandler((wc, perm, origin) => perm === 'media' && okOrigin(origin));
  win.loadURL(`http://localhost:${PORT}/`);
  win.on('closed', () => { win = null; });
  srv.exited.then(() => { if (!quitting) { quitting = true; dialog.showErrorBox('iGateX', 'サーバーが止まりました。アプリを終了します。'); app.exit(1); } });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  if (quitting || !srv) return;
  quitting = true; e.preventDefault();
  stopServer(srv, PORT).finally(() => app.exit(0));
});
