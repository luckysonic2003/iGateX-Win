#!/usr/bin/env node
'use strict';
// iGateX 本体: 無線機(KISS: USB/Bluetooth シリアル or KISS-TCP) <-> APRS-IS <-> ブラウザUI
// 依存パッケージなし (Node.js 18+)
const http = require('http');
const fs = require('fs');
const net = require('net');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const kiss = require('./kiss');
const AGW_POLL_MS = +process.env.IGATE_AGW_POLL_MS || 10000; // AGWPE の送信待ちを聞く間隔
const AGW_STUCK_MS = +process.env.IGATE_AGW_STUCK_MS || 60000; // 送信待ちが、これだけ減らなければ、警告する
const TX_STUCK_MS = 15000; // 書き込みがこれだけ進まなければ「詰まった」とみなす(電波が混んで、無線機が送信待ちのときに、途中で切らないため)
const agw = require('./agw');
const ax25 = require('./ax25');
const { IGate, HEARD_TTL, TOCALL } = require('./igate');
const { DprsRx } = require('./dprs');
const { sendMail } = require('./mailer');
const { sendDiscord, validUrl: discordUrlOk } = require('./discord');
const { formatPosition, passcode, MICE_MSGS, SYMBOL_TABLE, PHG_DIRS } = require('./aprs');
const { normalizeKeys } = require('./symbols');

// ---------- 引数 ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };
// 設定の保存先: ソフトを入れ替えても消えないよう、ホーム配下の固定の場所に置く（Windows: %APPDATA%\iGateX\config.json）
function defaultConfigPath() {
  const os = require('os'), home = os.homedir();
  return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'iGateX', 'config.json');
}
const CONFIG_PATH = path.resolve(arg('--config', defaultConfigPath()));
// 旧名 (aprs-igate) の設定フォルダがあれば、iGateX の設定として引き継ぐ (設定・保存状態。ログは移さない)
if (!argv.includes('--config') && !fs.existsSync(CONFIG_PATH)) {
  try {
    const oldDir = path.join(path.dirname(path.dirname(CONFIG_PATH)), 'aprs-igate');
    if (fs.existsSync(path.join(oldDir, 'config.json'))) {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.copyFileSync(path.join(oldDir, 'config.json'), CONFIG_PATH); fs.chmodSync(CONFIG_PATH, 0o600);
      const st = path.join(oldDir, 'config.state.json');
      if (fs.existsSync(st)) fs.copyFileSync(st, CONFIG_PATH.replace(/\.json$/, '') + '.state.json');
      console.log(`旧い設定 (aprs-igate) を引き継ぎました: ${oldDir}`);
    }
  } catch { /* 引き継げなくても起動する */ }
}
// 旧版が実行ファイルの隣に作った config.json があれば、新しい場所へ引き継ぐ
const LEGACY_PATHS = [path.join(__dirname, 'config.json'), path.join(path.dirname(process.execPath), 'config.json'), path.join(process.cwd(), 'config.json')];
if (!argv.includes('--config') && !fs.existsSync(CONFIG_PATH)) {
  for (const p of LEGACY_PATHS) {
    try { if (fs.existsSync(p)) { fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true }); fs.copyFileSync(p, CONFIG_PATH); fs.chmodSync(CONFIG_PATH, 0o600); console.log(`旧い設定を引き継ぎました: ${p}`); break; } } catch { /* 次の候補へ */ }
  }
}

// ---------- 設定 ----------
const ST2_KEYS = ['dxIs','dxRf','dxReset','dxUnit','callsign','passcode','isHost','isPort','isServers','filter','lat','lon','symbolTable','symbolCode','comment','beaconPath','beaconIsMin','beaconRfMin','isAutoConnect','gateRfToIs','gateIsToRf','txEnabled','rxOnly','gatePath','digipeat','digiMode','excludeCalls','uiFlood','uiTrace','uiLimit','localMin','localMaxDigis','noGate','msgMin1','msgMin2','msgMin3','igateStatus','phg']; // TNC2が、TNC1とは別に持つ設定の項目
const DEFAULTS = {
  callsign: '', passcode: '',
  station2: { dxIs: false, dxRf: false, dxReset: 'hour', dxUnit: 'km', callsign: '', passcode: '', isHost: 'rotate.aprs2.net', isPort: 14580, isServers: ['', '', ''], filter: '', lat: 0, lon: 0, symbolTable: 'I', symbolCode: '&', comment: 'iGateX', beaconPath: 'NOGATE', beaconIsMin: 30, beaconRfMin: 30, isAutoConnect: true, gateRfToIs: true, gateIsToRf: false, txEnabled: false, rxOnly: false, gatePath: '', digipeat: false, digiMode: 'fillin', isToRfRules: [], rateLimit: { min1: 6, min2: 10, min3: 15 }, phg: { enabled: false, power: 5, height: 5, gain: 5, dir: 0, rate: 1 }, excludeCalls: [], uiFlood: '', uiTrace: '', uiLimit: 10, localMin: 30, localMaxDigis: 0, noGate: 'NOGATE,RFONLY', msgMin1: 8, msgMin2: 12, msgMin3: 16, igateStatus: true }, // TNC2の設定 (TNC1とは別に持つ: 自局・APRS-IS・ビーコン・ゲート・吐き出しルール・デジピーター)
  isHost: 'rotate.aprs2.net', isPort: 14580, isServers: ['', '', ''], filter: '',
  dprs: { enabled: false, path: '', baud: 9600, callsign: '', passcode: '', servers: ['', '', ''], lat: 0, lon: 0, comment: 'D-PRS iGateX', beaconMin: 30, concurrent: false }, // D-PRSモードは、APRS-IS・自局位置・ビーコンを、通常のAPRSとは別に持つ
  tnc: { type: 'none', path: '', baud: 9600, host: '127.0.0.1', port: 8001, kissInit: false, kissCmd: '^M\nHB 9600\nKISS ON\nRESTART', kissExit: true, autoConnect: true, txDelayMs: 200, txTail: 4, slotTime: 10, persist: 64, fullDup: false, stallMin: 15, keepAliveMin: 2, autoRestart: false, gate: true, beacon: true, digi: true, agwPort: 0 },
  tnc2: { type: 'none', path: '', baud: 9600, host: '127.0.0.1', port: 8001, kissInit: false, kissCmd: '^M\nHB 9600\nKISS ON\nRESTART', kissExit: true, autoConnect: true, txDelayMs: 200, txTail: 4, slotTime: 10, persist: 64, fullDup: false, stallMin: 15, keepAliveMin: 2, autoRestart: false, gate: true, beacon: true, digi: true, agwPort: 0 },
  lat: 0, lon: 0, symbolTable: 'I', symbolCode: '&', comment: 'iGateX',
  beaconPath: 'NOGATE', beaconIsMin: 30, beaconRfMin: 30,
  isAutoConnect: true, gateRfToIs: true, gateIsToRf: false, txEnabled: false, rxOnly: false, gatePath: '',
  digipeat: false, digiMode: 'fillin', autoReply: true, autoReplyText: 'AA:Msg Acked', msgCommands: true, isToRfRules: [],
  rateLimit: { min1: 6, min2: 10, min3: 15 },
  phg: { enabled: false, power: 5, height: 5, gain: 5, dir: 0, rate: 1 },
  excludeCalls: [], deviceCustom: [], uiFlood: '', uiTrace: '', uiLimit: 10, localMin: 30,
  localMaxDigis: 0, noGate: 'NOGATE,RFONLY', msgMin1: 8, msgMin2: 12, msgMin3: 16, igateStatus: true, // ローカル局の最大デジ段数 / ISへ出さない経路 / ローカル局宛メッセージの上限(1・2・3分間。0=制限なし) / IGateのステータスを送る
  dxIs: false, dxRf: false, dxReset: 'hour', dxUnit: 'km',
  objects: [], // 作成したオブジェクト { name, lat, lon, symbolTable, symbolCode, comment, enabled(自局ビーコンの後に続けて送る), onAir(送信済みで未取り消し), lastSent, lastResult }
  mail: { enabled: false, host: 'smtp.gmail.com', port: 465, user: '', pass: '', to: '' },
  discord: { enabled: false, url: '' },
  notify: { alert: true, recover: true, daily: true, dailyHour: 8 }, // メール・Discord共通の「知らせる内容」
  retainMin: 60, logKeepDays: 30, alertEnabled: true, alertMin: 3, logEnabled: true, listen: '127.0.0.1:8082',
};
const DPRS_SERVER = { host: 'd-prs.d-star.info', port: 14580 }; // D-PRS 専用の APRS-IS サーバー (DPRS Interface の既定と同じ)
let config = JSON.parse(JSON.stringify(DEFAULTS));
try {
  const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  config = { ...config, ...saved, tnc: { ...config.tnc, ...(saved.tnc || {}) }, tnc2: { ...config.tnc2, ...(saved.tnc2 || {}) }, station2: { ...config.station2, ...(saved.station2 || {}) }, mail: { ...config.mail, ...(saved.mail || {}) }, discord: { ...config.discord, ...(saved.discord || {}) }, notify: { ...config.notify, ...(saved.notify || {}) } };
  if (!saved.notify && saved.mail) for (const k of ['alert', 'recover', 'daily', 'dailyHour']) if (saved.mail[k] !== undefined) config.notify[k] = saved.mail[k]; // ver.1.21 のメール設定から引き継ぐ
  for (const k of ['alert', 'recover', 'daily', 'dailyHour']) delete config.mail[k];
  if (config.phg && config.phg.rate === undefined) config.phg.rate = 1; // 以前の設定には5桁目がないので、既定の 1 にする
  for (const k of ['tnc', 'tnc2']) { config[k].gate = true; config[k].beacon = true; config[k].digi = true; } // 役割ごとの許可は画面にない。v1.4.0 の不具合でオフのまま保存された設定を、オンに戻す
  if (config.comment === 'APRS IGate') config.comment = 'iGateX'; // 名前の変更に合わせて、既定のままのコメントだけ更新
  // 受信が静かなだけで自動でKISSを再開始すると、TH-D75が固まることがあったため、一度だけ「しない」に戻す
  if (!(saved.tnc && saved.tnc.restartMig)) { config.tnc.autoRestart = false; config.tnc.restartMig = true; }
  // 旧版(共通の間隔 beaconMin / RF送信チェック beaconRf)から、インターネット側・RF側の個別間隔へ移行
  if (saved.beaconIsMin === undefined && saved.beaconRfMin === undefined) {
    const m = Number.isFinite(+saved.beaconMin) ? +saved.beaconMin : 30;
    config.beaconIsMin = m; config.beaconRfMin = saved.beaconRf === false ? 0 : m;
  }
  delete config.beaconMin; delete config.beaconRf;
} catch (e) {
  if (e.code !== 'ENOENT') { // 壊れた設定ファイルは上書きせず退避する（初回=ファイルなしは何もしない）
    try { fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.broken-' + Date.now()); console.log('設定ファイルを読めませんでした。退避して初期値で起動します:', e.message); } catch { /* 無視 */ }
  }
}

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + '.tmp'; // 書き込み途中で止まっても壊れないよう、一時ファイル→置き換え
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

const RULE_TYPES = ['any', 'position', 'status', 'weather'];
function sanitizeRule(o) {
  if (!o || typeof o !== 'object') throw new Error('ルールが不正です');
  if (o.type === 'message') throw new Error('メッセージは、ルールの対象外です'); // 旧版で「メッセージ」を選んでいたルールは、移行のときに破棄される
  const name = String(o.name ?? '').replace(/[|~\r\n]/g, '').trim().slice(0, 20);
  if (!name) throw new Error('ルール名を入力してください');
  const calls = String(o.calls ?? '').toUpperCase().replace(/[^A-Z0-9*?,\- ]/g, '').split(/[,\s]+/).filter(Boolean).slice(0, 200).join(',');
  const miceMessages = (Array.isArray(o.miceMessages) ? o.miceMessages : []).filter((m) => MICE_MSGS.includes(m));
  const symbols = normalizeKeys(o.symbols).slice(0, 300); // 旧版の名前('car'など)は '/>' '\\>' の形へ変換される
  const n = (v, d) => (Number.isFinite(+v) ? +v : d);
  const minSpeedKmh = Math.max(0, Math.min(500, n(o.minSpeedKmh, 0)));
  const list = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9*?,\- ]/g, '').split(/[,\s]+/).filter(Boolean).slice(0, 200).join(',');
  const objects = list(o.objects), dests = list(o.dests);
  if (!calls && !miceMessages.length && !symbols.length && !(minSpeedKmh > 0) && !objects && !dests) throw new Error('コールサイン・オブジェクト名・宛先・Mic-Eメッセージ・シンボル・速度のどれか1つは指定してください（無条件の吐き出しはできません）');
  return {
    name, calls, objects, dests, miceMessages: [...new Set(miceMessages)], symbols: [...new Set(symbols)], minSpeedKmh,
    type: RULE_TYPES.includes(o.type) ? o.type : 'any',
    path: IGate.parsePath(o.path).join(','), // 不正なら例外
    port: [1, 2].includes(Math.floor(+o.port)) ? Math.floor(+o.port) : 0, // RFへ出すポート (0 = 両方 / 1・2 = Port1・Port2。TNCに2つ目の無線ポートがあるときだけ効く)
    enabled: o.enabled === true || o.enabled === 'true',
  };
}

// 旧形式(キーワード/距離)のルールを新形式へ。新形式として成立しないものは捨てる
function migrateRules(list) {
  const out = [];
  for (const r of Array.isArray(list) ? list : []) {
    try { out.push(sanitizeRule(r)); } catch { /* 条件が成立しない旧ルールは破棄 */ }
  }
  return out;
}

function sanitizeRate(r) {
  const v = (x, d) => Math.max(1, Math.min(100, Number.isFinite(+x) ? Math.floor(+x) : d));
  r = r || {};
  return { min1: v(r.min1, 6), min2: v(r.min2, 10), min3: v(r.min3, 15) };
}

if (config.listen === '127.0.0.1:8080') config.listen = '127.0.0.1:8082'; // 旧既定値から移行
config.isToRfRules = migrateRules(config.isToRfRules);
config.station2.isToRfRules = migrateRules(config.station2.isToRfRules);
// Web UI の待ち受け: 引数(--port / --lan)があればそれを優先、なければ設定の「待ち受け」(再起動後に有効)
const [LISTEN_HOST, LISTEN_PORT] = (() => {
  const l = String(config.listen || '127.0.0.1:8082');
  const m = /^(?:(.*):)?(\d+)$/.exec(l);
  return [m && m[1] ? m[1] : '127.0.0.1', m ? +m[2] : 8082];
})();
const PORT = argv.includes('--port') ? parseInt(arg('--port', '8082'), 10) : LISTEN_PORT;
const APP = argv.includes('--app'); // インストーラー版(専用ウィンドウ)から起動したとき。ポートは --port、公開(LAN)は設定の待ち受けに従う
const LAN = argv.includes('--lan') || ((!argv.includes('--port') || APP) && !['127.0.0.1', 'localhost', '::1'].includes(LISTEN_HOST));
const BIND = argv.includes('--lan') ? '0.0.0.0' : (argv.includes('--port') && !APP) ? '127.0.0.1' : LISTEN_HOST;
// iPhone等から開くURLが毎回変わらないよう、合言葉(トークン)は設定フォルダに保存して使い回す
function lanToken() {
  if (process.env.IGATE_TOKEN) return process.env.IGATE_TOKEN;
  const f = path.join(path.dirname(CONFIG_PATH), 'lan-token.txt');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{18}$/.test(t)) return t; } catch { /* 初回 */ }
  const t = crypto.randomBytes(9).toString('hex');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t + '\n', { mode: 0o600 }); } catch { /* 保存できなくても動く */ }
  return t;
}
const TOKEN = LAN ? lanToken() : null;
function lanUrls() {
  if (!LAN) return [];
  const ifs = Object.values(require('os').networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal);
  return ifs.map((i) => `http://${i.address}:${PORT}/?token=${TOKEN}`);
}
for (const k of ['beaconPath', 'gatePath']) { try { config[k] = IGate.parsePath(config[k]).join(','); } catch { /* 不正な値はそのまま。送信時に理由を表示する */ } }

function sanitizeConfig(inp) {
  const c = {};
  const str = (v, max = 80) => String(v ?? '').trim().slice(0, max);
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  const bool = (v) => v === true || v === 'true';
  if ('callsign' in inp) c.callsign = str(inp.callsign, 9).toUpperCase();
  if (inp.station2 && typeof inp.station2 === 'object') { // TNC2の設定は、TNC1と同じ規則で検査する
    const { station2: _n, tnc: _t, tnc2: _t2, ...q } = inp.station2, qc = sanitizeConfig(q), o = {};
    for (const k of ST2_KEYS) if (k in qc) o[k] = qc[k];
    c.station2 = o;
  }
  if (inp.passcode) c.passcode = str(inp.passcode, 6);
  if ('isHost' in inp) c.isHost = str(inp.isHost, 100) || DEFAULTS.isHost;
  if ('isPort' in inp) c.isPort = num(inp.isPort, 14580);
  if ('isServers' in inp) {
    const list = (Array.isArray(inp.isServers) ? inp.isServers : []).slice(0, 3).map((s) => str(s, 120));
    while (list.length < 3) list.push('');
    for (const s of list) if (s && !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(s)) throw new Error(`サーバーの書式が不正です: ${s}（例 hakata.aprs2.net:14580）`);
    const sv = list.map(parseServer);
    if (!sv[0]) throw new Error('サーバー（主）を選んでください');
    if (!sv[1]) throw new Error('サーバー（副）を選んでください（予備は空欄でかまいません）');
    if (sv[0].host.toLowerCase() === sv[1].host.toLowerCase()) throw new Error('主と副には、別のサーバーを選んでください（ポートは同じでもかまいません）');
    c.isServers = list;
    const first = parseServer(list.find(Boolean));
    if (first) { c.isHost = first.host; c.isPort = first.port; }
  }
  if ('filter' in inp) c.filter = str(inp.filter, 200);
  if (inp.phg && typeof inp.phg === 'object') {
    const p = inp.phg, n = (v, d, lo, hi) => Math.max(lo, Math.min(hi, num(v, d)));
    c.phg = { enabled: bool(p.enabled), power: n(p.power, 5, 0, 1000), height: n(p.height, 5, 0, 9000), gain: n(p.gain, 5, 0, 30), dir: Math.floor(n(p.dir, 0, 0, 8)), rate: Math.floor(n(p.rate, 1, 0, 9)) };
  }
  if ('deviceCustom' in inp) c.deviceCustom = (Array.isArray(inp.deviceCustom) ? inp.deviceCustom : []).slice(0, 50).map((x) => {
    x = x || {}; let tocall = String(x.tocall || '').trim().toUpperCase().slice(0, 12), mice = String(x.mice || '').trim().slice(0, 4);
    if (x.kind && x.key) { if (x.kind === 'mice') mice = String(x.key).trim().slice(0, 4); else tocall = String(x.key).trim().toUpperCase().slice(0, 12); } // 古い形式の登録も読む
    return { tocall, mice, name: String(x.name || '').trim().slice(0, 40) };
  }).filter((x) => (x.tocall || x.mice) && x.name);
  if ('excludeCalls' in inp) c.excludeCalls = (Array.isArray(inp.excludeCalls) ? inp.excludeCalls : String(inp.excludeCalls || '').split(/[,\s]+/)).map((s) => String(s).toUpperCase().trim()).filter((s) => /^[A-Z0-9]{1,9}(-\d{1,2})?\*?$/.test(s)).slice(0, 500);
  for (const k of ['uiFlood', 'uiTrace']) if (k in inp) c[k] = str(inp[k], 6).toUpperCase().replace(/[^A-Z]/g, '');
  if ('uiLimit' in inp) c.uiLimit = Math.max(1, Math.min(100, Math.floor(num(inp.uiLimit, 10))));
  if ('localMin' in inp) c.localMin = Math.max(1, Math.min(1440, Math.floor(num(inp.localMin, 30))));
  if ('localMaxDigis' in inp) c.localMaxDigis = Math.max(0, Math.min(8, Math.floor(num(inp.localMaxDigis, 0))));
  if ('noGate' in inp) c.noGate = [...new Set((Array.isArray(inp.noGate) ? inp.noGate : String(inp.noGate || '').split(/[,\s]+/)).map((s) => String(s).toUpperCase().trim()).filter((s) => /^[A-Z0-9]{1,9}(-\d{1,2})?$/.test(s)))].slice(0, 10).join(',');
  for (const [k, d] of [['msgMin1', 8], ['msgMin2', 12], ['msgMin3', 16]]) if (k in inp) c[k] = inp[k] === '' || inp[k] === null ? d : Math.max(0, Math.min(999, Math.floor(num(inp[k], d))));
  if ('igateStatus' in inp) c.igateStatus = bool(inp.igateStatus);
  for (const k of ['dxIs', 'dxRf', 'logEnabled', 'alertEnabled']) if (k in inp) c[k] = bool(inp[k]);
  if ('logKeepDays' in inp) c.logKeepDays = Math.max(1, Math.min(365, Math.floor(num(inp.logKeepDays, 30))));
  if ('alertMin' in inp) c.alertMin = Math.max(1, Math.min(120, Math.floor(num(inp.alertMin, 3))));
  if ('dxReset' in inp) c.dxReset = ['hour', 'day', 'never'].includes(inp.dxReset) ? inp.dxReset : 'hour';
  if ('dxUnit' in inp) c.dxUnit = inp.dxUnit === 'mi' ? 'mi' : 'km';
  if ('retainMin' in inp) c.retainMin = Math.max(1, Math.min(10080, Math.floor(num(inp.retainMin, 60))));
  if ('listen' in inp) { const l = str(inp.listen, 80); if (l && !/^[A-Za-z0-9.:-]+:\d{2,5}$/.test(l) && !/^\d{2,5}$/.test(l)) throw new Error('待ち受けは 127.0.0.1:8082 の形式で入力してください'); c.listen = l || DEFAULTS.listen; }
  if ('lat' in inp) c.lat = Math.max(-90, Math.min(90, num(inp.lat, 0)));
  if ('lon' in inp) c.lon = Math.max(-180, Math.min(180, num(inp.lon, 0)));
  if ('symbolTable' in inp) c.symbolTable = str(inp.symbolTable, 1) || 'I';
  if ('symbolCode' in inp) c.symbolCode = str(inp.symbolCode, 1) || '&';
  if ('comment' in inp) c.comment = str(inp.comment, 43).replace(/[\r\n|~]/g, ' ');
  if ('beaconPath' in inp) c.beaconPath = IGate.parsePath(inp.beaconPath).join(','); // 不正ならエラーを返す
  if ('isAutoConnect' in inp) c.isAutoConnect = bool(inp.isAutoConnect);
  if ('gatePath' in inp) c.gatePath = IGate.parsePath(inp.gatePath).join(',');
  for (const k of ['beaconIsMin', 'beaconRfMin']) if (k in inp) c[k] = Math.max(0, Math.min(1440, Math.floor(num(inp[k], 30))));
  for (const k of ['gateRfToIs', 'gateIsToRf', 'txEnabled', 'rxOnly', 'digipeat', 'autoReply', 'msgCommands']) if (k in inp) c[k] = bool(inp[k]);
  if ('autoReplyText' in inp) { const t = str(inp.autoReplyText, 67).replace(/[\r\n{|~]/g, ' ').trim(); c.autoReplyText = t || DEFAULTS.autoReplyText; }
  if ('digiMode' in inp) c.digiMode = inp.digiMode === 'wide' ? 'wide' : 'fillin';
  if (inp.mail && typeof inp.mail === 'object') {
    const m = inp.mail, o = {};
    if ('enabled' in m) o.enabled = bool(m.enabled);
    if ('host' in m) o.host = str(m.host, 100) || 'smtp.gmail.com';
    if ('port' in m) o.port = Math.max(1, Math.min(65535, Math.floor(num(m.port, 465))));
    if ('user' in m) o.user = str(m.user, 100);
    if (m.pass) o.pass = String(m.pass).replace(/\s+/g, '').slice(0, 100); // Gmailのアプリパスワードは、4文字ごとの空白を含めて貼り付けても動くようにする
    if ('to' in m) { o.to = str(m.to, 100); if (o.to && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(o.to)) throw new Error('送り先のメールアドレスが正しくありません'); }
    c.mail = o;
  }
  if (inp.discord && typeof inp.discord === 'object') {
    const d = inp.discord, o = {};
    if ('enabled' in d) o.enabled = bool(d.enabled);
    if (d.url) { o.url = str(d.url, 200); if (!discordUrlOk(o.url)) throw new Error('DiscordのウェブフックURLが正しくありません (https://discord.com/api/webhooks/… の形です)'); }
    c.discord = o;
  }
  if (inp.notify && typeof inp.notify === 'object') {
    const n = inp.notify, o = {};
    for (const k of ['alert', 'recover', 'daily']) if (k in n) o[k] = bool(n[k]);
    if ('dailyHour' in n) o.dailyHour = Math.max(0, Math.min(23, Math.floor(num(n.dailyHour, 8))));
    c.notify = o;
  }
  if (inp.dprs) {
    const d = inp.dprs, call = str(d.callsign, 12).toUpperCase().split('-')[0].replace(/[^A-Z0-9]/g, '').slice(0, 7);
    const sv = (Array.isArray(d.servers) ? d.servers : []).slice(0, 3).map((x) => { const t = str(x, 100); return parseServer(t) ? t : ''; }); while (sv.length < 3) sv.push('');
    const lat = Number(d.lat), lon = Number(d.lon);
    c.dprs = {
      enabled: bool(d.enabled), path: str(d.path, 200), baud: [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].includes(+d.baud) ? +d.baud : 9600,
      callsign: call, servers: ['', '', ''], lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : 0, lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : 0,
      concurrent: bool(d.concurrent), comment: str(d.comment, 43), beaconMin: Math.max(0, Math.min(1440, Math.floor(num(d.beaconMin, 30)))),
    };
    if (d.passcode) c.dprs.passcode = str(d.passcode, 6);
  }
  for (const key of ['tnc', 'tnc2']) if (inp[key]) {
    const t = inp[key];
    c[key] = {
      type: ['none', 'serial', 'tcp', 'agw'].includes(t.type) ? t.type : 'none',
      path: str(t.path, 200), baud: num(t.baud, 9600), host: str(t.host, 100) || '127.0.0.1', port: num(t.port, 8001),
      kissInit: bool(t.kissInit),
      kissExit: t.kissExit === undefined ? true : bool(t.kissExit),
      txDelayMs: Math.max(0, Math.min(2550, Math.round(num(t.txDelayMs, 200) / 10) * 10)),
      txTail: Math.max(0, Math.min(255, Math.floor(num(t.txTail, 4)))),
      slotTime: Math.max(0, Math.min(255, Math.floor(num(t.slotTime, 10)))),
      persist: Math.max(0, Math.min(255, Math.floor(num(t.persist, 64)))),
      fullDup: t.fullDup === undefined ? false : bool(t.fullDup),
      stallMin: Math.max(0, Math.min(240, Math.floor(num(t.stallMin, 15)))),
      keepAliveMin: Math.max(0, Math.min(60, Math.floor(num(t.keepAliveMin, 2)))),
      autoRestart: t.autoRestart === undefined ? false : bool(t.autoRestart), restartMig: true,
      autoConnect: t.autoConnect === undefined ? true : bool(t.autoConnect),
      gate: true, beacon: true, digi: true, // 役割ごとの許可は、画面に項目がないため、常にオン (v1.4.0 の不具合で、オフのまま保存された設定も、ここで直る)
      agwPort: Math.max(0, Math.min(15, Math.floor(num(t.agwPort, 0)))),
      agwPortB: (t.agwPortB === '' || t.agwPortB === null || t.agwPortB === undefined || !Number.isFinite(+t.agwPortB) || +t.agwPortB < 0) ? -1 : Math.min(15, Math.floor(+t.agwPortB)), // 2つ目の無線ポート (-1 = 使わない)
      kissCmd: String(t.kissCmd ?? '^M\nHB 9600\nKISS ON\nRESTART').replace(/[^\x20-\x7e\n]/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((l) => l.slice(0, 60)).join('\n') || '^M\nHB 9600\nKISS ON\nRESTART',
    };
  }
  return c;
}

// ---------- 状態 ----------
const status = { is: { state: 'off', note: '' }, is2: { state: 'off', note: '' }, tnc: { state: 'off', note: '' }, tnc2: { state: 'off', note: '' }, dprs: { state: 'off', note: '' }, dprsis: { state: 'off', note: '' } };
const packets = [];
const messages = [];
let pktId = 0;
const sseClients = new Set();

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(msg);
}
function setStatus(kind, state, note = '') {
  status[kind] = { state, note };
  broadcast('status', status);
}
const startedAt = Date.now();
const events = []; // 状態タブに出す、最近の出来事(再起動で消える)
const log = (text) => {
  console.log(`[${new Date().toISOString()}] ${text}`);
  const ev = { t: Date.now(), text }; events.push(ev); if (events.length > 60) events.shift();
  broadcast('log', ev);
};
const lastRx = { rf: 0, is: 0 };

function parseServer(s) {
  if (!s) return null;
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(String(s).trim());
  return m ? { host: m[1], port: m[2] ? +m[2] : 14580 } : null;
}
// 主 / 副 / 予備の順。未設定なら従来の isHost:isPort
function serverList(cl) {
  if (cl && cl.key === 'is2') { const q = config.station2, l = (q.isServers || []).map(parseServer).filter(Boolean); return l.length ? l : [{ host: q.isHost, port: q.isPort }]; }
  const E = effCfg();
  const l = (E.isServers || []).map(parseServer).filter(Boolean);
  return l.length ? l : [{ host: E.isHost, port: E.isPort }];
}

// ---------- APRS-IS クライアント ----------
const IS_QUICK_DROP_MS = Number(process.env.IGATE_IS_QUICK_MS) || 120000; // これより短くて切れたサーバーは、不安定とみなして、次のサーバーへ入れ替える
class IsClient {
  constructor(onLine, key = 'is') { this.key = key; this.onLine = onLine; this.sock = null; this.timer = null; this.keep = null; this.state = 'off'; this.wanted = false; this.idx = 0; this.cur = null; }
  start() {
    this.stop();
    this.idx = 0; this.failRun = 0;
    if (this.key === 'is2' && !splitOn()) { setStatus('is2', 'off', 'TNC2のコールサイン未設定'); return; }
    if (!(this.key === 'is2' ? config.station2.callsign : effCfg().callsign)) { setStatus(this.key, 'off', dprsOn() ? 'D-PRS のコールサイン未設定' : '自局コール未設定'); return; }
    this.wanted = true;
    this._connect();
  }
  stop() {
    this.wanted = false; stopNetWatch();
    clearTimeout(this.timer); clearInterval(this.keep); clearInterval(this.watch);
    if (this.sock) { this.sock.removeAllListeners(); this.sock.destroy(); this.sock = null; }
    this.state = 'off';
    setStatus(this.key, 'off');
  }
  _connect() {
    const list = serverList(this);
    if (this.idx >= list.length) this.idx = 0;
    const sv = list[this.idx]; this.cur = sv; this.reached = false; this.attempting = true;
    setStatus(this.key, 'connecting', `${sv.host}:${sv.port}`);
    if (this.idx > 0) log(`APRS-IS: ${['主', '副', '予備'][this.idx] || ''}サーバー ${sv.host}:${sv.port} に接続します`);
    const sock = net.connect(sv.port, sv.host);
    this.sock = sock;
    let buf = '';
    this.lastData = Date.now();
    clearInterval(this.watch);
    // 接続やログインが10秒で終わらない、またはつながった後に90秒何も届かない(サーバーが黙って落ちた)ときは、切断扱いにして次のサーバーへ
    this.watch = setInterval(() => {
      const idle = Date.now() - this.lastData;
      if (this.state !== 'connected' && idle > 10000) { sock.destroy(new Error('接続タイムアウト')); }
      else if (this.state === 'connected' && idle > 90000) { sock.destroy(new Error('サーバーから応答なし')); }
    }, 2000);
    sock.setEncoding('latin1');
    sock.on('connect', () => {
      const E = effCfg(), s2 = this.key === 'is2', lc = s2 ? config.station2.callsign : (E.loginCallsign || E.callsign); const pass = (s2 ? config.station2.rxOnly : E.rxOnly) ? '-1' : ((s2 ? config.station2.passcode : E.passcode) || String(passcode(lc)));
      const f = buildFilter(this); this.lastFilter = f;
      const filter = f ? ` filter ${f}` : '';
      sock.write(`user ${lc} pass ${pass} vers iGateX ${curVersion() || '1.0'}${filter}\r\n`);
      this.keep = setInterval(() => this.send('#keepalive'), 25000);
    });
    sock.on('data', (d) => {
      this.lastData = Date.now();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = /# logresp (\S+) (verified|unverified)/.exec(line);
        if (m) {
          this.state = 'connected'; this.reached = true; this.connAt = Date.now(); if (this.key === 'is') onIsConnected();
          setStatus(this.key, 'connected', `${this.cur.host}:${this.cur.port}${this.idx > 0 ? ` (${['主', '副', '予備'][this.idx]}で接続中)` : ''}  ` + (m[2] === 'verified' ? '認証OK' : '未認証（パスコード要確認／送信不可）'));
          if (this.key === 'is' && effCfg().beaconIsMin !== 0) setTimeout(() => beaconAndObjects('is'), 3000);
          if (this.key === 'is2' && config.station2.beaconIsMin !== 0) setTimeout(() => igate.beacon('is', 2), 3000);
        }
        this.onLine(line);
      }
    });
    let handled = false; // error と close の両方で呼ばれても、サーバーの切り替えは1回だけ
    const retry = (why) => {
      if (handled) return; handled = true; this.attempting = false;
      clearInterval(this.keep); clearInterval(this.watch);
      this.state = 'off';
      if (!this.wanted) return;
      startNetWatch();
      // つながらない、または、つながってもすぐ(2分以内)切れるサーバーは、潔く次のサーバーへ入れ替える(主と副を入れ替えて、そのまま使う)。
      // しばらくつながっていたサーバーが切れたときは、まず同じサーバーへつなぎ直す。主へは、自動では戻らない(再接続の回数を減らす)
      const n = serverList(this).length; let delay = 1500;
      const healthy = this.reached && Date.now() - (this.connAt || 0) >= IS_QUICK_DROP_MS;
      if (healthy) this.failRun = 0;
      else { this.idx = (this.idx + 1) % n; this.failRun = (this.failRun || 0) + 1; if (n > 1 && this.failRun % n === 0) delay = 10000; else if (n === 1) delay = Math.min(10000, 1500 * this.failRun); } // 全部のサーバーを試しても駄目なら、10秒待つ
      setStatus(this.key, 'connecting', `再接続待ち (${why})`);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.wanted && this._connect(), delay);
    };
    sock.on('error', (e) => retry(e.code || e.message));
    sock.on('close', () => retry('切断'));
  }
  send(line) {
    if (this.sock && !this.sock.destroyed && this.sock.writable) this.sock.write(line + '\r\n', 'latin1');
  }
}


// ---------- Windows: シリアルの橋渡し (PowerShell の System.IO.Ports。追加インストール不要) ----------
// 受信は「16進1行」で stdout へ、送信は「16進1行」を stdin から受け取り、書けたら "A"、失敗なら "F ..." を返す。
const WIN_SERIAL_PS = `param([string]$Port,[int]$Baud)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
try {
  $sp = New-Object System.IO.Ports.SerialPort $Port, $Baud, 'None', 8, 'One'
  $sp.ReadTimeout = 200; $sp.WriteTimeout = 4000; $sp.DtrEnable = $true; $sp.RtsEnable = $true; $sp.Handshake = 'None'
  $sp.Open()
} catch { [Console]::Out.WriteLine('E ' + $_.Exception.Message); exit 2 }
[Console]::Out.WriteLine('OK')
$buf = New-Object byte[] 4096
# Read stdin on a separate thread (runspace) and hand lines over through a queue.
# Console.In.ReadLineAsync is synchronous on .NET Framework, so reading stdin in the main loop
# would block serial receive until the next line arrives.
$q = New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]'
$rs = [runspacefactory]::CreateRunspace()
$rs.Open()
$pw = [powershell]::Create()
$pw.Runspace = $rs
[void]$pw.AddScript({ param($q) try { while ($true) { $l = [Console]::In.ReadLine(); if ($l -eq $null) { break }; $q.Enqueue($l) } } catch { } ; $q.Enqueue('EOF') }).AddArgument($q)
[void]$pw.BeginInvoke()
try {
  while ($true) {
    $n = $sp.BytesToRead
    if ($n -gt 0) { $k = $sp.Read($buf, 0, [Math]::Min(4096, $n)); [Console]::Out.WriteLine('R ' + [BitConverter]::ToString($buf, 0, $k).Replace('-', '')) }
    $line = $null
    if ($q.TryDequeue([ref]$line)) {
      if ($line -eq 'EOF') { break }
      $line = $line.Trim()
      if ($line.Length -ge 2) {
        $b = New-Object byte[] ($line.Length / 2)
        for ($j = 0; $j -lt $b.Length; $j++) { $b[$j] = [Convert]::ToByte($line.Substring($j * 2, 2), 16) }
        try { $sp.Write($b, 0, $b.Length); [Console]::Out.WriteLine('A') } catch { [Console]::Out.WriteLine('F ' + $_.Exception.Message) }
      }
    } elseif ($n -le 0) { Start-Sleep -Milliseconds 5 }
  }
} catch { [Console]::Out.WriteLine('E ' + $_.Exception.Message); exit 3 }
finally { try { $sp.Close() } catch {} }
`;
function winSerialScript() {
  const p = path.join(os.tmpdir(), 'igatex-serial.ps1');
  try { if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== WIN_SERIAL_PS) fs.writeFileSync(p, WIN_SERIAL_PS); } catch { /* ignore */ }
  return p;
}

// ---------- 診断ログ (送信が止まった原因を調べるための記録。logs/diag.log) ----------
const DIAG_PATH = path.join(path.dirname(CONFIG_PATH), 'logs', 'diag.log');
function diag(event, extra) {
  try {
    const t = tnc, now = Date.now(), ago = (x) => (x ? Math.round((now - x) / 1000) : null);
    const rec = {
      time: new Date(now).toISOString(), event, extra: extra || undefined, health: t.health(),
      txFrames: t.txFrames, txStuck: t.txStuck || 0, txErr: t.txErr || '', okAgoSec: ago(t.okAt), errAgoSec: ago(t.errAt),
      rxAgoSec: ago(t.lastRxAt), rxBytes: t.rxBytes, rxFrames: t.rxFrames, idleEmits: t.dec ? t.dec.idleEmits : 0, kissStarted: !!t.kissStarted,
      lastTxHex: t.lastTxHex || '', upSec: Math.round(process.uptime()), is: status.is.state,
    };
    fs.mkdirSync(path.dirname(DIAG_PATH), { recursive: true });
    try { if (fs.statSync(DIAG_PATH).size > 512 * 1024) fs.renameSync(DIAG_PATH, DIAG_PATH.replace(/\.log$/, '.old.log')); } catch { /* 無ければ何もしない */ }
    fs.appendFile(DIAG_PATH, JSON.stringify(rec) + '\n', () => {});
  } catch { /* 記録できなくても動作は続ける */ }
}

// ---------- TNC (KISS: シリアル / TCP) ----------
class Tnc {
  constructor(onFrame, key = 'tnc') { this.key = key; this.n = key === 'tnc2' ? 2 : 1; this.agw = null; this.onFrame = onFrame; this.timer = null; this.wanted = false; this.writer = null; this.closer = null; this.fd = null; this.kissStarted = false; this.lastExitAt = 0; this.rxBytes = 0; this.rxFrames = 0; this.badFrames = 0; this.txFrames = 0; this.txBytes = 0; this.txErr = ''; this.lastRxAt = 0; this.lastAuto = 0; this.lostFn = null; this.portMiss = 0; this.portChkAt = 0; }
  cfg() { return config[this.key]; }
  start() {
    this.stop();
    const t = this.cfg();
    if (dprsOn()) { setStatus(this.key, 'off', 'D-PRSモード中は使いません'); return; }
    if (t.type === 'none') { setStatus(this.key, 'off'); return; }
    this.wanted = true;
    this._connect();
  }
  stop() {
    this.wanted = false;
    clearTimeout(this.timer);
    if (this.kissStarted && this.fd && this.cfg().kissExit !== false) { // TH-D75 を通常のTNCモードへ戻す (KISS終了 C0 FF C0)
      try { if (this.writer) this.writer(Buffer.from([0xc0, 0xff, 0xc0])); this.lastExitAt = Date.now(); } catch { /* ignore */ }
    }
    this.kissStarted = false; this.fd = null;
    if (this.closer) { try { this.closer(); } catch { /* ignore */ } }
    this.writer = null; this.closer = null;
    setStatus(this.key, 'off');
  }
  _retry(why) {
    if (this.writer) diag('reconnect', why);
    this.writer = null;
    if (!this.wanted) return;
    setStatus(this.key, 'connecting', `再接続待ち (${why})`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wanted && this._connect(), 5000);
  }
  _connect() {
    const t = this.cfg();
    const wait = 1200 - (Date.now() - this.lastExitAt); // KISS終了直後は本体の復帰を待つ
    if (wait > 0) { clearTimeout(this.timer); this.timer = setTimeout(() => this.wanted && this._connect(), wait); return; }
    this.rxBytes = 0; this.rxFrames = 0; this.badFrames = 0; this.lastRxAt = Date.now(); this.lastAuto = Date.now();
    if (this.dec) this.dec.stop();
    this.agw = null;
    if (t.type === 'agw') { this._connectAgw(t); return; }
    const dec = this.dec = new kiss.Decoder((data) => {
      const f = ax25.decode(data);
      if (f) { this.rxFrames++; this.onFrame(f, this.n); } else { this.badFrames++; this.lastBadHex = Buffer.from(data).toString('hex').slice(0, 160); }
    });
    if (t.type === 'tcp') {
      setStatus(this.key, 'connecting', `${t.host}:${t.port}`);
      const sock = net.connect(t.port, t.host);
      this.closer = () => { sock.removeAllListeners(); sock.destroy(); };
      sock.on('connect', () => { this.writer = (b) => sock.write(b); setStatus(this.key, 'connected', `KISS-TCP ${t.host}:${t.port}`); });
      sock.on('data', (b) => { this.rxBytes += b.length; this.lastRxAt = Date.now(); dec.push(b); });
      sock.on('error', (e) => this._retry(e.code || e.message));
      sock.on('close', () => this._retry('切断'));
      return;
    }
    // シリアル (COMポート。PowerShell経由)
    if (!t.path) { setStatus(this.key, 'off', 'ポート未指定'); return; }
    setStatus(this.key, 'connecting', t.path);
    this._openWinSerial(t, dec);
  }
  _openWinSerial(t, dec) {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', winSerialScript(), String(t.path), String(t.baud)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let closed = false, ready = false, inflight = false, stuckRun = 0, tm = null, rbuf = '', curQ = null;
    const queue = [];
    const done = (why) => { if (closed) return; closed = true; clearTimeout(tm); try { ps.kill(); } catch { /* ignore */ } this._retry(why); };
    const pump = () => {
      if (closed || !ready || inflight || !queue.length) return;
      inflight = true;
      const qi = queue.shift(); curQ = { qWait: Date.now() - qi.t, t0: Date.now() };
      try { ps.stdin.write((this.needSync && qi.b[0] === 0xc0 ? (this.needSync = false, Buffer.concat([Buffer.from([0xc0]), qi.b])) : qi.b).toString('hex') + '\n'); } catch { inflight = false; return; }
      tm = setTimeout(() => { // 15秒たっても書けた返事が来ない = 詰まった
        this.txStuck = (this.txStuck || 0) + 1; stuckRun++; this.errAt = Date.now(); this.txErr = `送信が詰まりました (${this.txStuck}回)`;
        log(`TNCへの書き込みが詰まりました (連続${stuckRun}回)`); diag('write-stuck', `連続${stuckRun}回`); this.kissStarted = false; this.needSync = true; try { igate.noteTxStuck(); } catch { /* ignore */ }
        done('送信詰まり→再接続');
      }, TX_STUCK_MS);
    };
    const line = (s) => {
      if (s === 'OK') { ready = true; setStatus(this.key, 'connected', `KISS ${t.path}`); onReady(); pump(); }
      else if (s === 'A') { clearTimeout(tm); inflight = false; stuckRun = 0; this.okAt = Date.now(); if (curQ && curQ.qWait + (Date.now() - curQ.t0) > 1500) log(`TNCへの書き込みが遅れました: 順番待ち ${(curQ.qWait / 1000).toFixed(1)}秒 + 書き込み ${((Date.now() - curQ.t0) / 1000).toFixed(1)}秒`); pump(); }
      else if (s.startsWith('F ')) { clearTimeout(tm); inflight = false; this.errAt = Date.now(); this.txErr = '書き込み失敗: ' + s.slice(2, 80); log('TNCへの書き込みに失敗: ' + s.slice(2, 120)); diag('write-fail', s.slice(2, 120)); pump(); }
      else if (s.startsWith('R ')) { const b = Buffer.from(s.slice(2), 'hex'); this.rxBytes += b.length; this.lastRxAt = Date.now(); dec.push(b); }
      else if (s.startsWith('E ')) { const m = s.slice(2, 100); this.errAt = Date.now(); this.txErr = m; done(/Open|access|denied|拒否|存在|exist|find/i.test(m) ? 'ポートを開けません: ' + m : m); }
    };
    ps.stdout.setEncoding('utf8'); ps.stdout.on('data', (d) => { rbuf += d; let i; while ((i = rbuf.indexOf('\n')) >= 0) { const s = rbuf.slice(0, i).trim(); rbuf = rbuf.slice(i + 1); if (s) line(s); } });
    ps.stdin.on('error', () => {});
    ps.on('error', (e) => done(e.code || e.message));
    ps.on('close', () => done('切断'));
    this.closer = () => { closed = true; clearTimeout(tm); try { ps.stdin.end(); } catch { /* ignore */ } setTimeout(() => { try { ps.kill(); } catch { /* ignore */ } }, 1500).unref(); };
    this.writer = (b) => { if (closed) return; if (queue.length > 50) queue.shift(); queue.push({ b, t: Date.now() }); pump(); };
    this.lostFn = done;
    this.fd = ps;
    setStatus(this.key, 'connecting', t.path);
    const onReady = () => {
      const sendStart = t.kissInit && t.kissExit !== false;
      if (sendStart) this.sendInit(500);
      else if (t.kissInit) { this.kissStarted = true; log('本体はKISSのままの前提で、開始コマンドは送りません(KISSが消えているときは「KISS再開始」を押してください)'); }
      this.sendParams(sendStart ? 500 + String(t.kissCmd || '').split('\n').filter(Boolean).length * 600 + 800 : 500);
    };
  }
  // AGWPE (TCP): AGWTracker・ソフトモデムなどから、生のAX.25フレームを受け取り、送る
  _connectAgw(t) {
    setStatus(this.key, 'connecting', `${t.host}:${t.port}`);
    this.dec = null;
    const radioPort = Math.max(0, Math.min(15, Math.floor(+t.agwPort || 0)));
    // 2つ目の無線ポート: AGWPE に無線機が2台あるとき、1つのコールサインで、両方のポートを使う (UI-View32 の Port1・Port2 と同じ)
    const pb = (t.agwPortB === '' || t.agwPortB === null || t.agwPortB === undefined) ? -1 : Math.floor(+t.agwPortB);
    const radioPorts = pb >= 0 && pb <= 15 && pb !== radioPort ? [radioPort, pb] : [radioPort];
    this.agwInfo = null; this.agwOut = null; this.agwOutP = {}; this.agwRx = radioPorts.map(() => 0); this.portHeard = new Map();
    const dec = new agw.Decoder((kind, port, data) => {
      if (kind === 'R') { const v = agw.parseVersion(data); if (v) { this.agwInfo = { ...(this.agwInfo || {}), version: `${v.major}.${v.minor}` }; log(`AGWPE のバージョン: ${v.major}.${v.minor}`); } return; }
      if (kind === 'G') {
        const p = agw.parsePorts(data);
        if (p) {
          this.agwInfo = { ...(this.agwInfo || {}), ports: p }; log(`AGWPE の無線ポート: ${p.map((s, i) => `${i + 1}=${s}`).join(' / ') || '(なし)'}`);
          const miss = radioPorts.filter((x) => x >= p.length); if (miss.length) { this.agwInfo.portMissing = true; log(`警告: AGWPE に無線ポート ${miss.map((x) => x + 1).join('・')} がありません（${p.length} 個）。設定の「AGWPE 無線ポート」を確かめてください`); }
        }
        return;
      }
      if (kind === 'y') { if (radioPorts.includes(port)) { this.agwOutP[port] = agw.parseOutstanding(data) || 0; this._agwOutstanding(Math.max(...radioPorts.map((x) => this.agwOutP[x] || 0)), log); } return; }
      if (kind !== 'K' || !radioPorts.includes(port)) return;
      this.lastRxAt = Date.now();
      const f = ax25.decode(data);
      if (f) {
        const pi = radioPorts.indexOf(port) + 1; f.rxPort = pi; this.agwRx[pi - 1]++; // どのポートで聞こえたか (1 / 2)
        if (radioPorts.length > 1) { this.portHeard.set(String(f.src).toUpperCase(), { port: pi, t: Date.now() }); if (this.portHeard.size > 3000) { const lim = Date.now() - 6 * 3600000; for (const [k, v] of this.portHeard) if (v.t < lim) this.portHeard.delete(k); } }
        this.rxFrames++; this.onFrame(f, this.n);
      } else { this.badFrames++; this.lastBadHex = Buffer.from(data).toString('hex').slice(0, 160); }
    });
    const sock = net.connect(t.port, t.host);
    let poll = null;
    this.closer = () => { clearInterval(poll); sock.removeAllListeners(); sock.destroy(); };
    sock.on('connect', () => {
      this.agw = { radioPort, radioPorts }; this.writer = (b) => sock.write(b);
      sock.write(agw.registerRaw());
      sock.write(agw.requestVersion()); sock.write(agw.requestPorts()); // AGWPE のバージョンと無線ポートの一覧を聞く
      poll = setInterval(() => { try { for (const rp of radioPorts) sock.write(agw.requestOutstanding(rp)); } catch { /* ignore */ } }, AGW_POLL_MS); // 送信待ちフレーム数を、定期的に聞く
      if (poll.unref) poll.unref();
      setStatus(this.key, 'connected', `AGWPE ${t.host}:${t.port} (無線ポート ${radioPorts.map((x) => x + 1).join('・')})`);
    });
    sock.on('data', (b) => { this.rxBytes += b.length; dec.push(b); });
    sock.on('error', (e) => this._retry(e.code || e.message));
    sock.on('close', () => this._retry('切断'));
  }
  // AGWPE の送信待ちフレーム数 (n)。0より大きい状態が、AGW_STUCK_MS 以上続いたら、警告する (勝手に、つなぎ直しはしない)
  _agwOutstanding(n, log) {
    if (n === null || n === undefined) return;
    const now = Date.now(), o = this.agwOut || (this.agwOut = { n: 0, since: 0, warned: false });
    o.n = n;
    if (!(n > 0)) { if (o.warned) log('AGWPE の送信待ちが、なくなりました'); o.since = 0; o.warned = false; if (this.agwInfo) this.agwInfo.stuck = false; return; }
    if (!o.since) o.since = now;
    if (now - o.since >= AGW_STUCK_MS) {
      if (this.agwInfo) this.agwInfo.stuck = true;
      if (!o.warned) { o.warned = true; log(`警告: AGWPE の送信待ちが ${Math.round(AGW_STUCK_MS / 1000)} 秒以上減りません（${n} 件）。AGWPE と無線機の接続・送信（PTT）を確かめてください`); }
    }
  }
  // 状態の3段階: 異常(確実な失敗が最近あり、その後に成功がない) / 静か(受信がしばらくないだけ) / 正常
  health() {
    if (!this.writer) return 'off';
    if (this.errAt && Date.now() - this.errAt < 600000 && !(this.okAt > this.errAt)) return 'error';
    const stall = (this.cfg().stallMin || 0) * 60000;
    if (stall > 0 && Date.now() - this.lastRxAt > stall) return 'quiet';
    return 'ok';
  }
  healthText() { return this.health() === 'error' ? (this.txErr || '異常') : ''; }
  // 開始コマンドを順に送る。^M ^C などのキャレット表記は制御文字へ変換し、行末にCRが無ければ付ける
  sendInit(delay = 0) {
    const fd = this.fd;
    String(this.cfg().kissCmd || '^M\nHB 9600\nKISS ON\nRESTART').split('\n').filter(Boolean).forEach((c, i) => setTimeout(() => {
      if (this.writer === null || this.fd !== fd) return;
      let out = c.replace(/\^([@A-Z[\\\]^_])/g, (_, ch) => String.fromCharCode(ch.charCodeAt(0) - 64));
      if (!out.endsWith('\r')) out += '\r';
      this.writer(Buffer.from(out, 'latin1')); this.kissStarted = true; log(`TNCへ開始コマンド送信: ${c}`);
    }, delay + i * 600));
  }
  // KISSパラメータ(TXDELAY)をTNCへ送る。0なら何も送らず本体の設定のままにする
  sendParams(delay = 0) { // KISSパラメータ(TXDELAY, Persist, SlotTime, TXtail, FullDuplex)をTNCへ送る
    const fd = this.fd, t = this.cfg();
    const list = [];
    if (t.txDelayMs > 0) list.push([1, Math.min(255, Math.round(t.txDelayMs / 10)), `Tx Delay ${Math.round(t.txDelayMs / 10)}`]);
    list.push([2, t.persist ?? 64, `Persist ${t.persist ?? 64}`], [3, t.slotTime ?? 10, `Slot Time ${t.slotTime ?? 10}`], [4, t.txTail ?? 4, `Tx Tail ${t.txTail ?? 4}`], [5, t.fullDup ? 1 : 0, `Full Dup ${t.fullDup ? 'ON' : 'OFF'}`]);
    setTimeout(() => {
      if (this.writer === null || this.fd !== fd) return;
      for (const [cmd, v] of list) this.writer(kiss.param(cmd, Math.max(0, Math.min(255, Math.floor(+v || 0)))));
      log(`TNCへ KISSパラメータを設定: ${list.map((x) => x[2]).join(' / ')}`);
    }, delay);
  }
  // KISSアイコンが消えたときの手動復帰: いったんKISS終了を送ってから開始コマンドを送り直す(重複送信で誤データにならないように)
  restartKiss() {
    if (this.cfg().type !== 'serial' || !this.writer || this.fd === null) throw new Error('シリアルでTNCに接続しているときだけ使えます');
    this.writer(Buffer.from([0xc0, 0xff, 0xc0]));
    this.lastExitAt = Date.now();
    this.sendInit(1200);
    this.sendParams(1200 + String(this.cfg().kissCmd || '').split('\n').filter(Boolean).length * 600 + 800);
  }
  // 5秒ごとの見張り: ポートが消えたら再接続 / 受信が途絶えたら(設定により)KISSを再開始
  watch() {
    if (!this.wanted || !this.writer) return;
    const t = this.cfg(), now = Date.now();
    // 生存確認: 無害なKISS設定フレーム(TXDELAY)を定期的に書き、USB経路が詰まっていないかを調べる。
    // 書き込みが15秒進まなければ、通常の「送信詰まり」の処理(破棄→連続2回で再接続・異常通知)が働く。
    const ka = (t.keepAliveMin || 0) * 60000;
    if (ka > 0 && t.type !== 'agw' && t.txDelayMs > 0 && now - (this.lastKeepAt || 0) >= ka) {
      this.lastKeepAt = now;
      if (now - (this.okAt || 0) >= ka) { this.writer(kiss.param(1, Math.min(255, Math.round(t.txDelayMs / 10)))); this.keepSent = (this.keepSent || 0) + 1; }
    }
    // 診断ログ: 状態が変わったとき、および10分ごと
    const hs = this.health();
    if (hs !== this.lastHs) { diag('health:' + hs); this.lastHs = hs; this.lastDiagAt = now; }
    else if (now - (this.lastDiagAt || 0) >= 600000) { diag('periodic'); this.lastDiagAt = now; }
    // ポートの存在確認(Windows): 無線機の電源オフ・USB抜けでCOMが消えたら、連続3回で切断扱いにして再接続待ちへ
    if (t.type === 'serial' && this.lostFn && t.path) {
      refreshWinPorts();
      if (winPortsOkAt > 0 && now - winPortsOkAt < 20000) {
        if (winPortsOkAt !== this.portChkAt) {
          this.portChkAt = winPortsOkAt;
          if (winPorts.some((p) => p.path.toUpperCase() === String(t.path).toUpperCase())) this.portMiss = 0;
          else if (++this.portMiss >= 3) { this.portMiss = 0; log(`${t.path} が見つかりません(電源オフ/USB抜け)。再接続を待ちます`); this.lostFn('ポートが消えました'); return; }
        }
      }
    }
    const stall = (t.stallMin || 0) * 60000;
    if (stall > 0 && t.autoRestart === true && now - this.lastRxAt > stall && now - this.lastAuto > stall) {
      this.lastAuto = now; this.lastRxAt = now;
      log(`TNCから${t.stallMin}分間受信がないため自動で復旧します`);
      if (t.type === 'serial' && t.kissInit) { try { this.restartKiss(); } catch (e) { log(e.message); } }
      else if (t.type === 'serial' && this.lostFn) this.lostFn('受信途絶→再接続');
      else if (t.type === 'tcp') this.start();
    }
  }
  // どのポートへ送るか: 0 = 全てのポート / 1・2 = その番号のポート。meta.rxPort = 聞こえたポート(デジピート・問い合わせへの返事) / meta.portCall = その局が最後に聞こえたポート(その局宛のメッセージ・ACK)
  pickPort(meta) {
    if (!this.agw || !this.agw.radioPorts || this.agw.radioPorts.length < 2 || !meta) return 0;
    if (meta.rxPort >= 1) return meta.rxPort;
    if (meta.portCall) { const h = this.portHeard && this.portHeard.get(String(meta.portCall).trim().toUpperCase()); if (h && Date.now() - h.t < 6 * 3600000) return h.port; }
    return 0;
  }
  send(frameBuf, portSel = 0) {
    if (!this.writer) throw new Error('TNC未接続');
    if (this.agw) {
      const all = this.agw.radioPorts || [this.agw.radioPort];
      const ports = portSel >= 1 && portSel <= all.length ? [all[portSel - 1]] : all;
      for (const rp of ports) { const out = agw.encodeTx(frameBuf, rp); this.writer(out); this.txFrames++; this.txBytes += out.length; this.lastTxHex = out.toString('hex').slice(0, 120); }
      return;
    }
    const out = kiss.encode(frameBuf);
    this.writer(out); this.txFrames++; this.txBytes += out.length; this.lastTxHex = out.toString('hex').slice(0, 120);
  }
}

// ---------- IGate 配線 ----------
const is = new IsClient((line) => igate.onIs(line));
const is2 = new IsClient((line) => igate.onIs(line, 2), 'is2'); // コール分けのとき、TNC2用のAPRS-IS接続
function splitOn() { return !!(config.station2 && config.station2.callsign); } // TNC2のコールサインが設定されている = TNC2は独立に動く
const tnc = new Tnc((frame, n) => igate.onRf(frame, n), 'tnc');
const tnc2 = new Tnc((frame, n) => igate.onRf(frame, n), 'tnc2');
const tncList = [tnc, tnc2];

// ---------- D-PRS (D-STAR の GPS-A) の受信。無線機のデータポートを、読むだけで開く (Windows: PowerShell 経由) ----------
const dprsRx = new DprsRx((tnc2) => { const f = ax25.parseTNC2(tnc2); if (!f) return false; igate.onDprs(f); return true; });
class DprsLink {
  constructor() { this.timer = null; this.wanted = false; this.proc = null; this.lastRxAt = 0; }
  start() {
    this.stop();
    const d = config.dprs;
    if (!d.enabled) { setStatus('dprs', 'off'); return; }
    if (!d.path) { setStatus('dprs', 'off', 'ポート未指定'); return; }
    this.wanted = true; this._open();
  }
  stop() {
    this.wanted = false; clearTimeout(this.timer);
    const p = this.proc; this.proc = null;
    if (p) { try { p.stdin.end(); } catch { /* ignore */ } setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, 1000).unref(); }
    setStatus('dprs', 'off');
  }
  _retry(why) {
    this.proc = null;
    if (!this.wanted) return;
    setStatus('dprs', 'connecting', `再接続待ち (${why})`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wanted && this._open(), 5000);
  }
  _open() {
    const d = config.dprs;
    setStatus('dprs', 'connecting', d.path);
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', winSerialScript(), String(d.path), String(d.baud)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc = ps;
    let closed = false, rbuf = '';
    const done = (why) => { if (closed) return; closed = true; try { ps.kill(); } catch { /* ignore */ } if (this.proc === ps) this._retry(why); };
    ps.stdout.setEncoding('utf8');
    ps.stdout.on('data', (b) => {
      rbuf += b; let i;
      while ((i = rbuf.indexOf('\n')) >= 0) {
        const s = rbuf.slice(0, i).trim(); rbuf = rbuf.slice(i + 1);
        if (s === 'OK') { setStatus('dprs', 'connected', `D-PRS ${d.path}`); log(`D-PRS: ${d.path} (${d.baud}bps) を開きました`); }
        else if (s.startsWith('R ')) { this.lastRxAt = Date.now(); dprsRx.push(Buffer.from(s.slice(2), 'hex')); }
        else if (s.startsWith('E ')) { const m = s.slice(2, 100); done(/Open|access|denied|拒否|存在|exist|find/i.test(m) ? 'ポートを開けません: ' + m : m); }
      }
    });
    ps.stdin.on('error', () => {});
    ps.on('error', (e) => done(e.code || e.message));
    ps.on('close', () => done('切断'));
  }
}
const dprs = new DprsLink();

// ---------- D-PRS 用の APRS-IS 接続 (通常の APRS も同時に動かすときだけ使う。送信専用) ----------
class DprsIs {
  constructor() { this.sock = null; this.timer = null; this.keep = null; this.watch = null; this.wanted = false; this.idx = 0; this.state = 'off'; this.reached = false; this.lastData = 0; this.cur = null; }
  active() { const d = config.dprs; return !!(d && d.enabled && d.concurrent); }
  servers() { return [DPRS_SERVER]; } // D-PRS 専用サーバーに固定
  start() {
    this.stop();
    if (!this.active()) return;
    if (!config.dprs.callsign) { setStatus('dprsis', 'off', 'D-PRS のコールサイン未設定'); return; }
    this.wanted = true; this.idx = 0; this._connect();
  }
  stop() {
    this.wanted = false; clearTimeout(this.timer); clearInterval(this.keep); clearInterval(this.watch);
    if (this.sock) { this.sock.removeAllListeners(); this.sock.on('error', () => {}); this.sock.destroy(); this.sock = null; }
    this.state = 'off'; setStatus('dprsis', 'off');
  }
  _connect() {
    const list = this.servers();
    if (this.idx >= list.length) this.idx = 0;
    const sv = list[this.idx]; this.cur = sv; this.reached = false;
    setStatus('dprsis', 'connecting', `${sv.host}:${sv.port}`);
    const sock = net.connect(sv.port, sv.host);
    this.sock = sock; let buf = ''; this.lastData = Date.now();
    clearInterval(this.watch);
    this.watch = setInterval(() => {
      const idle = Date.now() - this.lastData;
      if (this.state !== 'connected' && idle > 10000) sock.destroy(new Error('接続タイムアウト'));
      else if (this.state === 'connected' && idle > 90000) sock.destroy(new Error('サーバーから応答なし'));
    }, 2000);
    sock.setEncoding('latin1');
    sock.on('connect', () => {
      const d = config.dprs, call = d.callsign + '-IS', pass = d.passcode || String(passcode(call)); // ログインは「-IS」(DPRS Interface と同じ)。局名・ビーコンは「-I」
      sock.write(`user ${call} pass ${pass} vers iGateX ${curVersion() || '1.0'} filter b/NOCALL-NONE\r\n`); // 送信専用: 何も流れてこないフィルタ
      this.keep = setInterval(() => this.send('#keepalive'), 25000);
    });
    sock.on('data', (dd) => {
      this.lastData = Date.now(); buf += dd; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = /# logresp (\S+) (verified|unverified)/.exec(line);
        if (m) {
          this.state = 'connected'; this.reached = true;
          setStatus('dprsis', 'connected', `${this.cur.host}:${this.cur.port}${this.idx > 0 ? ` (${['主', '副', '予備'][this.idx]}で接続中)` : ''} ${m[2] === 'verified' ? '認証OK' : '未認証（パスコードを確認してください）'}`);
          if (config.dprs.beaconMin > 0) setTimeout(dprsBeacon, 3000);
        }
      }
    });
    let handled = false;
    const retry = (why) => {
      if (handled) return; handled = true;
      clearInterval(this.keep); clearInterval(this.watch); this.state = 'off';
      if (!this.wanted) return;
      const n = this.servers().length; let delay = 1500;
      if (this.reached) this.idx = 0; else { this.idx = (this.idx + 1) % n; if (this.idx === 0) delay = 10000; }
      setStatus('dprsis', 'connecting', `再接続待ち (${why})`);
      clearTimeout(this.timer); this.timer = setTimeout(() => this.wanted && this._connect(), delay);
    };
    sock.on('error', (e) => retry(e.code || e.message));
    sock.on('close', () => retry('切断'));
  }
  send(line) {
    if (this.state === 'connected' && this.sock && !this.sock.destroyed && this.sock.writable) { this.sock.write(line + '\r\n', 'latin1'); return true; }
    return false;
  }
}
const dprsIs = new DprsIs();
// D-PRS 用のビーコン (同時運用のときだけ。通常のAPRSとは別の局として、-I・D& で出す)
function dprsBeacon() {
  const d = config.dprs;
  if (!dprsIs.active() || !d.callsign || (!d.lat && !d.lon)) return false;
  const info = '!' + formatPosition(d.lat, d.lon, 'D', '&') + String(d.comment || '').slice(0, 43);
  return dprsIs.send(`${d.callsign}-I>${TOCALL},TCPIP*:${info}`);
}
// D-PRS モード: 局のSSIDは必ず -I、ビーコンのシンボルは D-STAR ゲートウェイ (表 D / 記号 &) にする。設定そのものは変えず、動くときだけ置き換える
const dprsOn = () => !!(config.dprs && config.dprs.enabled && !config.dprs.concurrent); // 通常のAPRSを止めるモード (同時運用のときは false)
// D-PRSモードの間は、通常のAPRS (TNC・RF送信・デジピート・IS→RF・オブジェクトなど) を止め、
// APRS-IS・自局位置・ビーコンは D-PRS タブの設定を使う。局のSSIDは必ず -I、シンボルは D-STAR ゲートウェイ (表 D / 記号 &)
const effCfg = () => {
  if (!dprsOn()) return config;
  const d = config.dprs, sv = (d.servers || []).filter((x) => parseServer(x));
  const p0 = DPRS_SERVER;
  return { ...config, callsign: d.callsign ? d.callsign + '-I' : '', loginCallsign: d.callsign ? d.callsign + '-IS' : '', passcode: d.passcode || '', isHost: p0.host, isPort: p0.port, isServers: [`${DPRS_SERVER.host}:${DPRS_SERVER.port}`, '', ''], filter: '', rxOnly: false,
    lat: d.lat, lon: d.lon, comment: d.comment, symbolTable: 'D', symbolCode: '&', beaconIsMin: d.beaconMin, beaconRfMin: 0,
    gateRfToIs: true, gateIsToRf: false, txEnabled: false, digipeat: false, isToRfRules: [], autoReply: false, msgCommands: false, phg: { enabled: false }, objects: [], dxIs: false, dxRf: false };
};
const igate = new IGate(() => effCfg(), {
  sendIS: (line) => is.send(line),
  sendIS2: (line) => is2.send(line),
  sendDprsIS: (line) => dprsIs.send(line),
  // role: 'gate'(IS→RFの吐き出し) / 'beacon'(自局の送信・応答) / 'digi'(デジピート)。targets: 送るTNCの番号 (指定がなければ、役割がオンの全てのTNC)
  sendRF: (tnc2str, role = 'beacon', targets, meta) => {
    const f = ax25.parseTNC2(tnc2str);
    if (!f) throw new Error('不正なパケット');
    const buf = ax25.encode(f);
    let sent = 0, last = null;
    for (const t of tncList) {
      const c = config[t.key];
      if (!t.writer || c.type === 'none' || c[role] === false || (t.n === 2 && !splitOn())) continue;
      if (targets && targets.length && !targets.includes(t.n)) continue;
      try { t.send(buf, t.pickPort(meta)); sent++; } catch (e) { last = e; }
    }
    if (!sent) throw last || new Error('TNC未接続、または、この送信を許可したTNCがありません');
  },
});


function tncStat(t) {
  return { agw: (t.agwInfo || t.agw) ? { ...(t.agwInfo || {}), outstanding: t.agwOut ? t.agwOut.n : null, rxPorts: t.agwRx || null, radioPorts: t.agw && t.agw.radioPorts ? t.agw.radioPorts.map((x) => x + 1) : null } : null, bytes: t.rxBytes, frames: t.rxFrames, bad: t.badFrames, kissSent: t.kissStarted, idleEmits: t.dec ? t.dec.idleEmits : 0, txFrames: t.txFrames, txBytes: t.txBytes, txErr: t.txErr, txStuck: t.txStuck || 0, lastTxHex: t.lastTxHex || '', lastBadHex: t.lastBadHex || '', idleSec: t.lastRxAt ? Math.floor((Date.now() - t.lastRxAt) / 1000) : 0, stallMin: config[t.key].stallMin, health: t.health(), healthText: t.healthText() };
}
// ---------- 受信データの保持 / ログ ----------
const STATE_PATH = CONFIG_PATH.replace(/\.json$/, '') + '.state.json';
const LOG_DIR = path.join(path.dirname(CONFIG_PATH), 'logs');
let stateDirty = false;
function pruneState() {
  const lim = Date.now() - (config.retainMin || 60) * 60000;
  while (packets.length && packets[0].t < lim) packets.shift();
}
function saveState() {
  if (!stateDirty) return;
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = STATE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ t: Date.now(), packets, dx: igate.st[1].dx, dx2: igate.st[2].dx, pktId }) /* メッセージの履歴は保存しない（終了するとリセット） */, { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH); stateDirty = false;
  } catch { /* 保存できなくても動作は続ける */ }
}
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    for (const p of s.packets || []) packets.push(p);
    if (s.dx) igate.st[1].dx = s.dx;
    if (s.dx2) igate.st[2].dx = s.dx2;
    pktId = Math.max(pktId, s.pktId || 0);
    pruneState();
  } catch { /* 初回・読めない場合は空から */ }
}
let logDay = '';
function logPacket(p) {
  if (!config.logEnabled) return;
  try {
    const d = new Date(p.t), pad = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    if (day !== logDay) { fs.mkdirSync(LOG_DIR, { recursive: true }); logDay = day; cleanLogs(); }
    fs.appendFile(path.join(LOG_DIR, `${day}.log`), `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${p.dir.toUpperCase()} ${p.raw}\n`, () => {});
  } catch { /* ログに書けなくても動作は続ける */ }
}
function cleanLogs() { // 保存日数(既定30日)より古いログは削除
  try { for (const f of fs.readdirSync(LOG_DIR)) { const fp = path.join(LOG_DIR, f); if (/^\d{8}\.log$/.test(f) && Date.now() - fs.statSync(fp).mtimeMs > (config.logKeepDays || 30) * 86400000) fs.unlinkSync(fp); } } catch { /* 無視 */ }
}

igate.on('packet', (p) => {
  const item = {
    id: ++pktId, t: p.t, dir: p.dir, raw: p.raw, type: p.parsed.type, gate: p.gate,
    src: p.frame && p.frame.src, dest: p.frame && p.frame.dest, parsed: p.parsed,
  };
  packets.push(item);
  if (packets.length > 300) packets.shift();
  if (p.dir === 'rf' || p.dir === 'is') lastRx[p.dir] = p.t || Date.now();
  broadcast('packet', item);
  logPacket(p);
});
igate.on('message', (m) => { messages.push({ ...m, dir: 'in' }); if (messages.length > 200) messages.shift(); broadcast('message', { ...m, dir: 'in' }); });
igate.on('ack', (a) => broadcast('ack', a));
igate.on('auto-reply', (r) => { const m = { t: Date.now(), to: r.to, text: r.text, id: r.id, dir: 'out', auto: true }; messages.push(m); if (messages.length > 200) messages.shift(); broadcast('message', m); });
igate.on('msg-status', (s) => { const m = messages.find((x) => x.dir === 'out' && x.id === s.id); if (m) { m.status = s.status; m.tries = s.tries; stateDirty = true; } broadcast('msg-status', s); });
igate.on('error-log', (t) => { log(t); broadcast('log', { text: t }); });
igate.on('info-log', (t) => log(t));
igate.on('rate-pause', () => log('吐き出しを3分間休止します（3分間の局数が上限に達しました）'));
igate.on('server', (l) => broadcast('server', { t: Date.now(), text: l }));

// 受信可能な局宛メッセージを IS から受けるため、フィルタを動的更新
// 基本フィルタ + (メッセージ中継: 聴取局宛 g/) + (吐き出しルールのコールサイン b/)
function buildFilter(cl = is) {
  const C = effCfg();
  if (cl.key === 'is2') { // TNC2用: 自分のコール宛 + TNC2で聞こえた局宛 + 指定のフィルター + 吐き出しルール
    const q = config.station2, port = cl.cur ? cl.cur.port : q.isPort;
    if (port === 14579 || (!q.filter && (port === 14580 || port === 10152))) return '';
    const ps = [], gc = [`${q.callsign.split('-')[0]}*`];
    if (q.filter) ps.push(q.filter);
    if (q.gateIsToRf) gc.push(...[...igate.heard].filter(([, h]) => ((h.tncMask || 1) & 2) && h.hops <= 2).slice(0, 30).map(([c]) => c));
    ps.push(`g/${gc.join('/')}`);
    { const bd = new Set(); for (const r of q.isToRfRules || []) { if (!r.enabled) continue; for (const c of String(r.calls || '').split(',').filter(Boolean)) if (/^[A-Z0-9-]+\*?$/.test(c)) bd.add(c); } if (bd.size) ps.push(`b/${[...bd].slice(0, 100).join('/')}`); }
    return ps.join(' ');
  }
  // T2(日本)サーバーの 14579/14580 は、フィルタ未指定なら日本の局だけが流れてくる。フィルタを付けると逆に絞り込まれるので、空のまま何も付けない
  const curPort = cl.cur ? cl.cur.port : C.isPort;
  // 14579 は日本のみ(フィルターは使えない)。14580 / 10152 は、フィルターが空欄ならサーバーの標準(14580=日本の局、10152=全世界)
  if (curPort === 14579 || (!C.filter && (curPort === 14580 || curPort === 10152))) return '';
  const parts = [];
  if (C.filter) parts.push(C.filter);
  const gcalls = [];
  if (C.callsign) gcalls.push(`${C.callsign.split('-')[0]}*`); // 自局宛のメッセージ(全SSID)は、フィルタに関係なく受け取る
  if (C.gateIsToRf) gcalls.push(...igate.heardCalls().filter((h) => h.hops <= 2).slice(0, 30).map((h) => h.call));
  if (gcalls.length) parts.push(`g/${gcalls.join('/')}`);
  const bud = new Set();
  for (const r of C.isToRfRules) {
    if (!r.enabled) continue;
    for (const c of String(r.calls || '').split(',').filter(Boolean)) if (/^[A-Z0-9-]+\*?$/.test(c)) bud.add(c);
  }
  if (bud.size) parts.push(`b/${[...bud].slice(0, 100).join('/')}`);
  return parts.join(' ');
}
function applyFilter() {
  for (const cl of [is, is2]) {
    if (cl.state !== 'connected') continue;
    const f = buildFilter(cl);
    if (f !== cl.lastFilter) { cl.lastFilter = f; cl.send(`#filter ${f}`); }
  }
}

// ---------- このPCのインターネット接続の見張り ----------
// サーバーの故障ではなく、PC自体のネットが切れたときに、はっきり知らせる。
// モバイルのテザリングで通信量を使わないよう、普段は何も見張らない。APRS-ISの接続が切れたときだけ見張りを始め、
// つながり直したら止める。見張りは、公開サーバーへ短いTCP接続を試す(最初の1つがつながれば、他へは試さない)。
// 全滅が2回続けば「切れた」、つながれば「復帰」。サーバー側の都合で切れただけ(ネットは生きている)なら、何も言わずに見張りを止める。
const netState = { online: null, since: Date.now() };
const NET_TARGETS = (process.env.IGATE_NET_TARGETS ? process.env.IGATE_NET_TARGETS.split(',') : ['1.1.1.1:443', '8.8.8.8:443', '9.9.9.9:443']).map((x) => { const [h, p] = x.split(':'); return { host: h, port: +p || 443 }; });
const NET_INTERVAL = +process.env.IGATE_NET_INTERVAL || 10000;
let netFails = 0, netTimer = null;
function probe(t) {
  return new Promise((resolve) => {
    const s = net.connect({ host: t.host, port: t.port });
    const end = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(3000, () => end(false));
    s.on('connect', () => end(true)); s.on('error', () => end(false));
  });
}
function netAnnounce(online) {
  netState.online = online; netState.since = Date.now();
  broadcast('net', netState);
  const msg = online ? 'PCのネット接続が復帰しました' : 'PCのネット接続が切れました';
  log(msg);
}
async function netCheck() {
  let ok = false;
  for (const t of NET_TARGETS) { if (await probe(t)) { ok = true; break; } }
  if (!netTimer) return; // 見張りが止められていたら何もしない
  if (ok) {
    netFails = 0;
    if (netState.online === false) netAnnounce(true);
    else { netState.online = true; broadcast('net', netState); }
    stopNetWatch(); // ネットは生きている: これ以上は見張らない(ISの再接続に任せる)
    // すでに接続の途中(再接続の1回目など)なら、何もしない。ここで二重につなぐと、主サーバーへ戻って、行ったり来たりの原因になる
    if (is.wanted && is.state !== 'connected' && !is.attempting) { clearTimeout(is.timer); is._connect(); }
  } else {
    netFails++;
    if (netFails >= 2 && netState.online !== false) netAnnounce(false);
  }
}
function startNetWatch() { // APRS-ISが切れたとき
  if (netTimer) return;
  netFails = 0;
  netTimer = setInterval(netCheck, NET_INTERVAL); netTimer.unref();
  setTimeout(() => { if (netTimer) netCheck(); }, 1500).unref();
}
function stopNetWatch() { clearInterval(netTimer); netTimer = null; netFails = 0; }
function onIsConnected() { // APRS-ISにつながった = ネットは生きている
  if (netState.online === false) netAnnounce(true);
  stopNetWatch();
}

// ---- メール通知 (異常・復旧・1日1回のレポート) ----
let mailLast = null; // 直近の送信結果 { t, ok, text }
async function mailSend(subject, text, force) {
  const m = config.mail || {};
  if (!force && !m.enabled) return;
  if (!m.to || !m.user || !m.pass) throw new Error('メールの設定が足りません (送り先・Gmailのアドレス・アプリパスワード)');
  const name = config.callsign ? ` ${config.callsign}` : '';
  try {
    await sendMail({ host: m.host, port: m.port, user: m.user, pass: m.pass, from: `iGateX <${m.user}>`, to: m.to, subject: `[iGateX${name}] ${subject}`, text });
    mailLast = { t: Date.now(), ok: true, text: subject };
  } catch (e) { mailLast = { t: Date.now(), ok: false, text: e.message }; log(`メール送信に失敗: ${e.message}`); throw e; }
}
let discordLast = null;
async function discordSend(subject, text, force) {
  const d = config.discord || {};
  if (!force && !d.enabled) return;
  if (!d.url) throw new Error('DiscordのウェブフックURLが入っていません');
  const name = config.callsign ? ` ${config.callsign}` : '';
  try { await sendDiscord(d.url, `**[iGateX${name}] ${subject}**\n${text}`); discordLast = { t: Date.now(), ok: true, text: subject }; }
  catch (e) { discordLast = { t: Date.now(), ok: false, text: e.message }; log(`Discord送信に失敗: ${e.message}`); throw e; }
}
function notifyEvent(kind, subject, body) { // 設定で許可された種類だけ、有効な通知先(メール・Discord)へ送る。失敗しても本体の動きには影響させない
  if (!(config.notify || {})[kind]) return;
  if ((config.mail || {}).enabled) mailSend(subject, body).catch(() => {});
  if ((config.discord || {}).enabled) discordSend(subject, body).catch(() => {});
}
function fmtDur(ms) { const m = Math.floor(ms / 60000); return m >= 1440 ? `${Math.floor(m / 1440)}日${Math.floor(m % 1440 / 60)}時間` : m >= 60 ? `${Math.floor(m / 60)}時間${m % 60}分` : `${m}分`; }
function fmtTime(t) { return t ? new Date(t).toLocaleString('ja-JP', { hour12: false }) : 'まだありません'; }
function dailyReportText() {
  const st = igate.stats, al = activeAlerts();
  return [`iGateX 稼働レポート (${fmtTime(Date.now())})`, '',
    `状態: ${al.length ? '要確認 - ' + al.map((a) => a.text).join(' / ') : '正常'}`,
    `稼働時間: ${fmtDur(Date.now() - startedAt)} (起動: ${fmtTime(startedAt)})`,
    `APRS-IS: ${status.is.state === 'connected' ? '接続中' : '切断'} / TNC: ${status.tnc.state === 'connected' ? '接続中' : '切断'}`,
    `最後のRF受信: ${fmtTime(lastRx.rf)} / 最後のIS受信: ${fmtTime(lastRx.is)}`,
    `RF受信 ${st.rfRx} 件 / RF→IS ${st.rfToIs} 件 / IS受信 ${st.isRx} 件 / IS→RF ${st.isToRf} 件 / デジピート ${st.digipeated} 件`,
    '(件数は起動してからの合計です)'].join('\n');
}
let lastDailyDay = '';
function dailyCheck() {
  const n = config.notify || {}; if (!n.daily || !((config.mail || {}).enabled || (config.discord || {}).enabled)) return;
  const d = new Date(), day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  if (d.getHours() !== n.dailyHour || day === lastDailyDay) return;
  lastDailyDay = day; notifyEvent('daily', '稼働レポート', dailyReportText());
}
setInterval(dailyCheck, 60000).unref();

// ---- 新しい版のお知らせ (GitHub Releases。知らせるだけで、自動では入れ替えません) ----
let updateInfo = null; // 新しい版があるときだけ { latest, url }
let updateNotified = '';
function curVersion() { try { return require('./package.json').version; } catch { return ''; } }
function updateRepo() { try { return String((require('./package.json').iGateX || {}).updateRepo || ''); } catch { return ''; } }
function isNewer(a, b) { // a が b より新しいか (数字の並びで比べる。例: ver.1.29 と 1.28.0)
  const x = String(a).match(/\d+/g) || [], y = String(b).match(/\d+/g) || [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const p = Number(x[i] || 0), q = Number(y[i] || 0); if (p !== q) return p > q; }
  return false;
}
async function checkUpdate() {
  const repo = updateRepo(), cur = curVersion();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !cur) return; // 配布元が未設定なら、何もしない
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { 'User-Agent': 'iGateX', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return;
    const j = await r.json(), tag = String(j.tag_name || '');
    if (!tag || !isNewer(tag, cur)) { updateInfo = null; return; }
    updateInfo = { latest: tag, url: /^https:\/\/github\.com\//.test(j.html_url || '') ? j.html_url : `https://github.com/${repo}/releases/latest` };
    if (updateNotified !== tag) { updateNotified = tag; log(`新しい版があります: ${tag} (今は ${cur})`); notifyEvent('alert', '新しい版があります', `iGateX の新しい版 ${tag} があります（今の版: ${cur}）。\n${updateInfo.url}`); }
  } catch { /* ネットがないときなどは、黙って次回にまわす */ }
}
setTimeout(checkUpdate, 30000).unref();
setInterval(checkUpdate, 12 * 3600 * 1000).unref();

// ---- 放置運用向けの異常監視 ----
// APRS-IS / TNC が一定時間つながらない・TNCが異常のとき、ログとStatusタブに表示し、戻ったら知らせる。
const alertState = {}; // key -> { since, notified }
function alertNotify(msg) {
  notifyEvent(/^復旧/.test(msg) ? 'recover' : 'alert', /^復旧/.test(msg) ? '復旧しました' : '異常: ' + msg.split(' (')[0], `${msg}\n\n${fmtTime(Date.now())}\nAPRS-IS: ${status.is.state} / TNC: ${status.tnc.state}`);
  log(msg);
}
function alertConditions() { // 今おかしいものの一覧 key -> 文章
  const out = {};
  if (is.wanted && status.is.state !== 'connected' && netState.online !== false) out.is = 'APRS-ISにつながっていません';
  if (tnc.wanted && status.tnc.state !== 'connected') out.tncConn = 'TNCにつながっていません';
  else if (status.tnc.state === 'connected') { try { if (tnc.health() === 'error') out.tncErr = `TNC異常: ${tnc.healthText()}`; } catch { /* ignore */ } }
  if (splitOn() && is2.wanted && status.is2.state !== 'connected' && netState.online !== false) out.is2 = 'APRS-IS（TNC2）につながっていません';
  if (config.tnc2.type !== 'none') {
    if (tnc2.wanted && status.tnc2.state !== 'connected') out.tnc2Conn = 'TNC2につながっていません';
    else if (status.tnc2.state === 'connected') { try { if (tnc2.health() === 'error') out.tnc2Err = `TNC2異常: ${tnc2.healthText()}`; } catch { /* ignore */ } }
  }
  return out;
}
function alertCheck() {
  if (config.alertEnabled === false) { for (const k of Object.keys(alertState)) delete alertState[k]; return; }
  const now = Date.now(), cur = alertConditions(), limit = (config.alertMin || 3) * 60000;
  for (const [k, text] of Object.entries(cur)) {
    const a = alertState[k] || (alertState[k] = { since: now, notified: false });
    a.text = text;
    if (!a.notified && now - a.since >= ((k === 'tncErr' || k === 'tnc2Err') ? 60000 : limit)) {
      a.notified = true;
      alertNotify(`${text} (${Math.round((now - a.since) / 60000) || 1}分以上)`, `${text.replace('APRS-IS', 'エーピーアールエス アイエス')}`);
    }
  }
  for (const k of Object.keys(alertState)) {
    if (cur[k]) continue;
    if (alertState[k].notified) alertNotify(`復旧しました: ${alertState[k].text.replace('につながっていません', 'に接続')}`, '復旧しました');
    delete alertState[k];
  }
}
function activeAlerts() { return Object.values(alertState).filter((a) => a.notified).map((a) => ({ text: a.text, since: a.since })); }
setInterval(alertCheck, 30000).unref();

setInterval(applyFilter, 60000);
setInterval(() => { tnc.watch(); tnc2.watch(); }, 5000).unref();

// ビーコン
let beaconTimers = [];
function restartBeacon() {
  const C = effCfg();
  beaconTimers.forEach(clearInterval); beaconTimers = [];
  // 0分 = その側へは送らない
  if (C.beaconIsMin > 0) beaconTimers.push(setInterval(() => beaconAndObjects('is'), C.beaconIsMin * 60000));
  if (dprsIs.active() && config.dprs.beaconMin > 0) beaconTimers.push(setInterval(dprsBeacon, config.dprs.beaconMin * 60000));
  if (C.beaconRfMin > 0) beaconTimers.push(setInterval(() => beaconAndObjects('rf'), C.beaconRfMin * 60000));
  { const q = config.station2; if (q && q.callsign) { // TNC2用のビーコン
    if (q.beaconIsMin > 0) beaconTimers.push(setInterval(() => igate.beacon('is', 2), q.beaconIsMin * 60000));
    if (q.beaconRfMin > 0) beaconTimers.push(setInterval(beaconAndObjects2, q.beaconRfMin * 60000)); } }
}

// ---- オブジェクト (作成・送信・取り消し) ----
function cleanObject(inp) {
  const name = String(inp.name ?? '').replace(/\s+$/, '');
  if (!name || name.length > 9 || !/^[\x20-\x7d]+$/.test(name) || /[|~]/.test(name) || /^\s/.test(name)) throw new Error('名前は、1〜9文字の英数字・記号です (日本語・先頭の空白は使えません)');
  const lat = Number(inp.lat), lon = Number(inp.lon);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('緯度は -90〜90 の数字で入力してください');
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error('経度は -180〜180 の数字で入力してください');
  const table = String(inp.symbolTable || '/'), code = String(inp.symbolCode || '/');
  if (!/^[\/\\0-9A-Z]$/.test(table) || !/^[\x21-\x7e]$/.test(code)) throw new Error('シンボルが正しくありません');
  const comment = String(inp.comment ?? '').slice(0, 43);
  if (!/^[\x20-\x7e]*$/.test(comment)) throw new Error('コメントは、英数字・記号だけです (日本語は使えません)');
  const rfTo = [1, 2, 3].includes(Math.floor(+inp.rfTo)) ? Math.floor(+inp.rfTo) : 1; // RFへ出すTNC (1=TNC1 / 2=TNC2 / 3=両方)。発信元のコールは、いつもTNC1
  return { name, lat, lon, symbolTable: table, symbolCode: code, comment, rfTo };
}
function objSend(o, live, which = 'both', rfN = 0) {
  const r = igate.sendObject(o, live, which, rfN);
  o.onAir = !!live; o.lastSent = Date.now(); o.lastResult = `インターネット: ${r.is} / RF: ${r.rf}`;
  log(`オブジェクト ${live ? '送信' : '取り消し'}: ${o.name} (${o.lastResult})`);
  return r;
}
// 自局ビーコンを送った直後に、有効なオブジェクトを続けて送る (送り先・間隔はビーコンの設定どおり。RFは送信キューで、ビーコンの次に並ぶ)
function beaconAndObjects(which = 'both') {
  const ok = igate.beacon(which);
  let any = false;
  for (const o of effCfg().objects || []) {
    if (!o.enabled) continue;
    try { objSend(o, true, which, which === 'rf' ? 1 : 0); any = true; } catch (e) { log(`オブジェクト送信に失敗: ${e.message}`); }
  }
  if (any) saveConfig();
  return ok;
}

// TNC2のRF側ビーコンの直後に、「RFへ出すTNC」にTNC2を含むオブジェクトを続けて送る (発信元のコールは、いつもTNC1。インターネットへは送らない)
function beaconAndObjects2() {
  igate.beacon('rf', 2);
  let any = false;
  for (const o of effCfg().objects || []) {
    if (!o.enabled || !(o.rfTo === 2 || o.rfTo === 3)) continue;
    try { objSend(o, true, 'rf', 2); any = true; } catch (e) { log(`オブジェクト送信に失敗: ${e.message}`); }
  }
  if (any) saveConfig();
}

function restartAll() {
  if (config.isAutoConnect !== false) is.start(); else { is.manualOff = true; setStatus('is', 'off', '手動接続待ち（「APRS-ISに接続」を押してください）'); }
  if (config.tnc.autoConnect !== false) tnc.start(); else setStatus('tnc', 'off', '手動接続待ち（「TNCに接続」を押してください）');
  if (config.tnc2.autoConnect !== false) tnc2.start(); else setStatus('tnc2', 'off', '手動接続待ち（「TNCに接続」を押してください）');
  if (config.station2.isAutoConnect !== false) is2.start(); else { is2.manualOff = true; setStatus('is2', 'off', '手動接続待ち（「APRS-ISに接続」を押してください）'); }
  dprs.start(); dprsIs.start();
  restartBeacon();
}

// ---------- HTTP ----------
const INDEX = path.join(__dirname, 'index.html');
// 単一実行ファイル(SEA)のときは埋め込みアセットから index.html を読む
let sea = null;
try { const m = require('node:sea'); if (m.isSea()) sea = m; } catch { /* 通常実行 */ }
const loadIndex = () => (sea ? Buffer.from(sea.getAsset('index.html')) : fs.readFileSync(INDEX));

function openBrowser(url) {
  const cmd = ['cmd', ['/c', 'start', '', url]];
  try { require('child_process').spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* ignore */ }
}

function publicConfig() {
  const { passcode: pc, mail, discord, ...rest } = config;
  const { pass: mp, ...mailRest } = mail || {};
  const { url: du, ...discRest } = discord || {};
  const { passcode: dpc, ...dprsRest } = rest.dprs || {};
  const { passcode: s2pc, ...s2rest } = rest.station2 || {};
  return { ...rest, station2: { ...s2rest, passSet: !!s2pc }, dprs: { ...dprsRest, passSet: !!dpc }, passcodeSet: !!pc, mail: { ...mailRest, passSet: !!mp }, discord: { ...discRest, urlSet: !!du } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 65536) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}

let winPorts = [], winPortsAt = 0, winPortsOkAt = 0;
function refreshWinPorts() {
  if (Date.now() - winPortsAt < 4000) return; winPortsAt = Date.now();
  let out = '';
  try {
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match '\\(COM\\d+\\)' } | ForEach-Object { $_.Name }; '---'; [System.IO.Ports.SerialPort]::GetPortNames()"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const kill = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 15000); kill.unref();
    c.stdout.on('data', (d) => { out += d.toString('utf8'); });
    c.on('error', () => {});
    c.on('close', () => {
      clearTimeout(kill);
      const [named, plain] = out.split('---'); const list = [], seen = new Set();
      for (const l of (named || '').split(/\r?\n/)) { const m = /^(.*)\((COM\d+)\)\s*$/.exec(l.trim()); if (m && !seen.has(m[2])) { seen.add(m[2]); list.push({ path: m[2], label: m[1].trim() || 'シリアル' }); } }
      for (const l of (plain || '').split(/\r?\n/)) { const p = l.trim(); if (/^COM\d+$/.test(p) && !seen.has(p)) { seen.add(p); list.push({ path: p, label: 'シリアル' }); } }
      winPorts = list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
      if (out.includes('---')) winPortsOkAt = Date.now();
    });
  } catch { /* ignore */ }
}
function listPorts() { refreshWinPorts(); return winPorts; }

function authed(req, url, res) {
  if (!TOKEN) return true;
  if (APP && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return true; // 専用ウィンドウ(このパソコン自身)は合言葉なしで開く
  const cookie = /(?:^|;\s*)tok=([^;]+)/.exec(req.headers.cookie || '');
  const given = url.searchParams.get('token') || (cookie && cookie[1]);
  if (given === TOKEN) {
    if (url.searchParams.get('token')) {
      res.writeHead(302, { 'Set-Cookie': `tok=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`, Location: '/' });
      res.end();
      return false;
    }
    return true;
  }
  res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('認証が必要です。起動時に表示されたURL(?token=...)でアクセスしてください。');
  return false;
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pwa = { '/manifest.webmanifest': ['application/manifest+json', null], '/icon-180.png': ['image/png', 'icon-180.png'], '/icon-192.png': ['image/png', 'icon-192.png'], '/icon-512.png': ['image/png', 'icon-512.png'], '/sym-0.png': ['image/png', 'sym-0.png'], '/sym-1.png': ['image/png', 'sym-1.png'], '/sym-2.png': ['image/png', 'sym-2.png'] }[url.pathname];
  if (pwa && req.method === 'GET') { // ホーム画面に追加するための情報 (認証なしで返しても害のない公開情報)
    try {
      const body = pwa[1] ? fs.readFileSync(path.join(__dirname, 'assets', pwa[1])) : JSON.stringify({ name: 'iGateX', short_name: 'iGateX', start_url: '/', display: 'standalone', background_color: '#0a1216', theme_color: '#0a1216', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }] });
      res.writeHead(200, { 'Content-Type': pwa[0], 'Cache-Control': 'public, max-age=86400' }); res.end(body);
    } catch { res.writeHead(404); res.end('not found'); }
    return;
  }
  if (!authed(req, url, res)) return;
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = loadIndex();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'POST' && url.pathname === '/api/shutdown' && req.headers['x-igate-shutdown'] === '1') {
      json(res, 200, { ok: true });
      console.log('\n新しい版の起動のため、停止します');
      setTimeout(() => { try { saveState(); } catch { /* ignore */ } try { tnc.stop(); tnc2.stop(); } catch { /* ignore */ } process.exit(0); }, 300);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return json(res, 200, {
        config: publicConfig(), status, stats: igate.stats, packets: packets.slice(-200),
        messages, heard: igate.heardCalls(), ports: listPorts(),
        beaconInfo: igate.beaconInfo(), rate: igate.rateStatus(), rate2: igate.rateStatus(2),
        net: netState, mailLast, discordLast, lan: { on: LAN, urls: lanUrls() }, update: updateInfo,
        health: { startedAt, now: Date.now(), lastRx, alerts: activeAlerts(), events: events.slice(-30), keepAwake: process.argv.includes('--keep-awake') },
        dx: igate.dxTextN(1), dx2: igate.dxTextN(2),
        meta: { miceMessages: MICE_MSGS, symbols: SYMBOL_TABLE, phgDirs: PHG_DIRS },
        dprsStats: { ...dprsRx.stats, concurrent: !!(config.dprs.enabled && config.dprs.concurrent), enabled: !!config.dprs.enabled, idleSec: dprs.lastRxAt ? Math.floor((Date.now() - dprs.lastRxAt) / 1000) : -1 },
        tncStats: tncStat(tnc), tncStats2: tncStat(tnc2),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, { status, stats: igate.stats, net: netState, update: updateInfo, version: curVersion(), health: { startedAt, now: Date.now(), lastRx, alerts: activeAlerts(), events: events.slice(-30), keepAwake: process.argv.includes('--keep-awake'), diagPath: DIAG_PATH }, tnc: { health: tnc.health(), healthText: tnc.healthText(), txFrames: tnc.txFrames, txStuck: tnc.txStuck || 0, lastRxAt: tnc.lastRxAt || 0, keepSent: tnc.keepSent || 0 } });
    }
    if (req.method === 'GET' && url.pathname === '/api/ports') return json(res, 200, { ports: listPorts() });
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      const hb = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/config') {
      const body = await readBody(req);
      const c = sanitizeConfig(body);
      { const a1 = { ...config.tnc, ...(c.tnc || {}) }, a2 = { ...config.tnc2, ...(c.tnc2 || {}) }; if (a1.type === 'serial' && a2.type === 'serial' && a1.path && a1.path.toUpperCase() === a2.path.toUpperCase()) throw new Error('TNC1とTNC2に、同じポートは指定できません。別のポートを選んでください'); }
      { const nd = { ...config.dprs, ...(c.dprs || {}) }, nt = { ...config.tnc, ...(c.tnc || {}) }; if (nd.enabled && nd.concurrent && nd.path && nt.type === 'serial' && nt.path === nd.path) throw new Error('通常の TNC と D-PRS に、同じポートは指定できません。別のポートを選んでください'); }
      // 変更された部分だけ再接続する（無関係な設定の保存でTNC/KISSを切らない）
      const isKey = (x) => JSON.stringify([x.callsign, x.passcode, x.isHost, x.isPort, x.isServers, x.rxOnly, x.dprs && x.dprs.enabled && !x.dprs.concurrent ? [x.dprs.callsign, x.dprs.passcode, x.dprs.servers] : 0]);
      const is2Key = (x) => JSON.stringify([x.station2 && [x.station2.callsign, x.station2.passcode, x.station2.isHost, x.station2.isPort, x.station2.isServers, x.station2.rxOnly]]), prevIs2 = is2Key(config), prevSt2 = JSON.stringify(config.station2 && [config.station2.beaconIsMin, config.station2.beaconRfMin, config.station2.callsign]);
      const tk = (t) => JSON.stringify({ ...t, autoConnect: 0 }); // 「起動時に自動で接続する」だけの変更では、TNCをつなぎ直さない
      const prevIs = isKey(config), prevTnc = tk(config.tnc), prevTnc2 = tk(config.tnc2), prevDprs = JSON.stringify(config.dprs);
      config = { ...config, ...c, dprs: { ...config.dprs, ...(c.dprs || {}) }, tnc: { ...config.tnc, ...(c.tnc || {}) }, tnc2: { ...config.tnc2, ...(c.tnc2 || {}) }, station2: { ...config.station2, ...(c.station2 || {}) }, mail: { ...config.mail, ...(c.mail || {}) }, discord: { ...config.discord, ...(c.discord || {}) }, notify: { ...config.notify, ...(c.notify || {}) } };
      saveConfig();
      if (isKey(config) !== prevIs && !is.manualOff) is.start(); else applyFilter();
      if (is2Key(config) !== prevIs2 && !is2.manualOff) is2.start(); else applyFilter();
      if (JSON.stringify(config.station2 && [config.station2.beaconIsMin, config.station2.beaconRfMin, config.station2.callsign]) !== prevSt2) restartBeacon();
      if (tk(config.tnc2) !== prevTnc2 && config.tnc2.type !== 'none' && (status.tnc2.state !== 'off' || config.tnc2.autoConnect !== false)) tnc2.start();
      if (tk(config.tnc2) !== prevTnc2 && config.tnc2.type === 'none') tnc2.stop();
      if (tk(config.tnc) !== prevTnc && config.tnc.type !== 'none' && (status.tnc.state !== 'off' || config.tnc.autoConnect !== false)) tnc.start();
      if (JSON.stringify(config.dprs) !== prevDprs) { const pd = JSON.parse(prevDprs), was = pd.enabled && !pd.concurrent; dprs.start(); dprsIs.start(); if (!!was !== dprsOn() && config.tnc.type !== 'none' && (dprsOn() || config.tnc.autoConnect !== false)) tnc.start(); } // D-PRSのオン/オフで、TNCを止める/戻す
      restartBeacon();
      return json(res, 200, { ok: true, config: publicConfig() });
    }
    if (req.method === 'POST' && url.pathname === '/api/mail-test') {
      try { await mailSend('テストメール', 'iGateX からのテストメールです。このメールが届けば、設定は正しいです。\n\n' + dailyReportText(), true); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/objects') return json(res, 200, { objects: config.objects || [] });
    if (req.method === 'POST' && url.pathname.startsWith('/api/object/')) {
      const b = await readBody(req), act = url.pathname.slice('/api/object/'.length);
      config.objects = config.objects || [];
      const find = (n) => config.objects.find((x) => x.name === n);
      let result = null;
      try {
        if (act === 'save') { // 追加 / 編集 (名前を変えるときは、元の名前を oldName で渡す)
          const c = cleanObject(b), old = find(b.oldName ?? c.name);
          if (c.name !== (old && old.name) && find(c.name)) throw new Error('同じ名前のオブジェクトが、すでにあります');
          if (old && old.name !== c.name && old.onAir) { objSend({ ...old }, false); old.onAir = false; } // 名前を変えたときは、古い名前のオブジェクトを取り消す
          if (old) Object.assign(old, c); else config.objects.push({ ...c, enabled: false, onAir: false });
          if (config.objects.length > 100) throw new Error('オブジェクトは100件までです');
        } else {
          const o = find(String(b.name || '')); if (!o) throw new Error('オブジェクトが見つかりません');
          if (act === 'send') result = objSend(o, true); // すぐ1回だけ送る (有効・無効は変えない)
          else if (act === 'enable') o.enabled = true; // 有効: 以降、自局ビーコンの後に続けて送る
          else if (act === 'disable') o.enabled = false; // 無効: 続けて送るのを止めるだけ (取り消しは送らない)
          else if (act === 'delete') { if (o.onAir) result = objSend(o, false); config.objects = config.objects.filter((x) => x !== o); } // 削除: 送信済みなら取り消し(Kill)を送り、一覧からも消す
          else throw new Error('不明な操作です');
        }
      } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      saveConfig();
      return json(res, 200, { ok: true, objects: config.objects, result });
    }
    if (req.method === 'POST' && url.pathname === '/api/discord-test') {
      try { await discordSend('テスト送信', 'iGateX からのテストです。このメッセージが届けば、設定は正しいです。\n\n' + dailyReportText(), true); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/message') {
      const b = await readBody(req);
      const r = igate.sendMessage(String(b.to || ''), String(b.text || ''), ['rf', 'is', 'both'].includes(b.via) ? b.via : 'is', b.path);
      const m = { t: Date.now(), to: r.to, text: r.text, id: r.id, dir: 'out' };
      messages.push(m);
      broadcast('message', m);
      return json(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && url.pathname === '/api/tnc') { // TNC専用の接続/切断
      const b = await readBody(req);
      const key = Number(b.n) === 2 ? 'tnc2' : 'tnc', tn = key === 'tnc2' ? tnc2 : tnc;
      if (b.action === 'connect') {
        if (b.tnc) { const c = sanitizeConfig({ [key]: b.tnc }); config[key] = { ...config[key], ...c[key] }; saveConfig(); }
        const t = config[key];
        if (dprsOn()) throw new Error('D-PRSモード中は、TNCを使いません（D-PRS のチェックを外すか、通常の APRS も同時に動かす設定にしてください）');
        if (t.type === 'none') throw new Error('TNCの方式（シリアル / KISS-TCP / AGWPE）を選んでください');
        if (t.type === 'serial' && !t.path) throw new Error('ポートを選んでください');
        { const o2 = key === 'tnc2' ? config.tnc : config.tnc2; if (t.type === 'serial' && o2.type === 'serial' && o2.path && o2.path.toUpperCase() === t.path.toUpperCase()) throw new Error('TNC1とTNC2に、同じポートは指定できません'); }
        tn.start();
      } else if (b.action === 'disconnect') {
        tn.stop();
      } else throw new Error('不正な操作です');
      return json(res, 200, { ok: true, status, config: publicConfig() });
    }
    if (req.method === 'POST' && url.pathname === '/api/is') { // APRS-IS専用の接続/切断
      const b = await readBody(req);
      if (Number(b.n) === 2) { // TNC2用のAPRS-IS
        if (b.action === 'connect') {
          if (b.is) { const qc = sanitizeConfig(b.is), o = {}; for (const k of ST2_KEYS) if (k in qc) o[k] = qc[k]; config.station2 = { ...config.station2, ...o }; saveConfig(); }
          if (!config.station2.callsign) throw new Error('TNC2のコールサインを入力してください');
          is2.manualOff = false; is2.start();
        } else if (b.action === 'disconnect') { is2.manualOff = true; is2.stop(); setStatus('is2', 'off', '切断しました'); } else throw new Error('不正な操作です');
        return json(res, 200, { ok: true, status, config: publicConfig() });
      }
      if (b.action === 'connect') {
        if (b.is) { config = { ...config, ...sanitizeConfig(b.is) }; saveConfig(); }
        if (!config.callsign) throw new Error('コールサインを入力してください');
        is.manualOff = false; is.start();
      } else if (b.action === 'disconnect') {
        is.manualOff = true; is.stop(); setStatus('is', 'off', '切断しました');
      } else throw new Error('不正な操作です');
      return json(res, 200, { ok: true, status, config: publicConfig() });
    }
    if (req.method === 'POST' && url.pathname === '/api/tnc/restart-kiss') { const b = await readBody(req); (Number(b.n) === 2 ? tnc2 : tnc).restartKiss(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/ratelimit') {
      const b = await readBody(req);
      const two = Number(b.n) === 2, tgt = two ? config.station2 : config; // n=2: TNC2用(コール分け)
      if (b.action === 'resume') igate.resume(two ? 2 : 1);
      else { tgt.rateLimit = sanitizeRate(b); saveConfig(); }
      return json(res, 200, { ok: true, rateLimit: tgt.rateLimit, rate: igate.rateStatus(two ? 2 : 1) });
    }
    if (req.method === 'POST' && url.pathname === '/api/rules') {
      const b = await readBody(req);
      const act = String(b.action || ''), tgt = Number(b.n) === 2 ? config.station2 : config; // n=2: TNC2用(コール分け)
      if (act === 'save') {
        const r = sanitizeRule(b.rule);
        const i = tgt.isToRfRules.findIndex((x) => x.name === r.name);
        if (i >= 0) tgt.isToRfRules[i] = r; else if (tgt.isToRfRules.length >= 30) throw new Error('ルールは30個までです'); else tgt.isToRfRules.push(r);
      } else if (act === 'delete') {
        const name = String((b.rule && b.rule.name) || '');
        tgt.isToRfRules = tgt.isToRfRules.filter((x) => x.name !== name);
      } else throw new Error('不正な操作です');
      saveConfig();
      applyFilter();
      return json(res, 200, { ok: true, rules: tgt.isToRfRules });
    }
    if (req.method === 'POST' && url.pathname === '/api/beacon') {
      const b2 = await readBody(req).catch(() => ({}));
      if (Number(b2.n) === 2) { const ok2 = igate.beacon('both', 2); return json(res, ok2 ? 200 : 400, { ok: ok2, error: ok2 ? undefined : 'TNC2のコールサインと位置を設定してください', result: ok2 ? igate.lastBeacon2 : undefined }); }
      const ok = beaconAndObjects();
      return json(res, ok ? 200 : 400, { ok, error: ok ? undefined : 'コールサインと位置を設定してください', result: ok ? igate.lastBeacon : undefined });
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    if (res.headersSent) res.end();
    else json(res, 400, { ok: false, error: e.message });
  }
});

let started = false;
function onListening() {
  if (started) return; started = true; // 再試行で待ち受けの通知が重なっても、起動処理は1回だけ
  console.log(`iGateX  http://localhost:${PORT}/`);
  refreshWinPorts();
  if (LAN) {
    for (const u of lanUrls()) console.log(`  LAN(iPhone等): ${u}`);
    console.log('  ※ このURLを知っている端末は設定変更・送信が可能です。信頼できるネットワークでのみ使用してください。');
  }
  console.log(`設定ファイル: ${CONFIG_PATH}`);
  loadState();
  restartAll();
  setInterval(() => { pruneState(); saveState(); }, 30000).unref();
  setInterval(() => igate.dxTick(), 30000).unref();
  setInterval(() => igate.msgTick(), 5000).unref();
  if (argv.includes('--keep-awake')) { // Windowsのスリープ防止 (画面は消えてもよい)
    try {
      const code = "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);' -Name K -Namespace W; [void][W.K]::SetThreadExecutionState([Convert]::ToUInt32('80000001',16)); while (Get-Process -Id " + process.pid + " -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 10 }";
      spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); console.log('スリープ防止: 有効 (SetThreadExecutionState)');
    } catch { /* ignore */ }
  }
  if (argv.includes('--open') || (sea && !argv.includes('--no-open'))) openBrowser(`http://localhost:${PORT}/${TOKEN ? '?token=' + TOKEN : ''}`);
}

// 同じポートで古い版が動いている場合: 古い方に終了を依頼して、入れ替わる（古い版が応じないときは、止め方を案内する）
function askOldToQuit() {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/shutdown', method: 'POST', headers: { 'X-Igate-Shutdown': '1' }, timeout: 3000 }, (x) => { x.resume(); resolve(x.statusCode === 200); });
    r.on('error', () => resolve(false)); r.on('timeout', () => { r.destroy(); resolve(false); });
    r.end();
  });
}
function startServer(attempt = 0) {
  const onErr = async (e) => {
    if (e.code === 'EADDRINUSE') {
      if (attempt < 4 && (attempt > 0 || await askOldToQuit())) { console.log('すでに起動している古いiGateXを終了して、入れ替えます…'); setTimeout(() => startServer(attempt + 1), 2000); return; }
      console.error(`\nポート ${PORT} は、すでに別のiGateX（または別のソフト）が使っています。`);
      console.error('古いiGateXを動かしているターミナルで Ctrl+C を押して止めてから、もう一度起動してください。');
      console.error('（ターミナルが見つからないときは、新しいターミナルで  pkill -f igatex.js  を実行すると止まります）');
      process.exit(1);
    }
    console.error(`起動できませんでした: ${e.message}`); process.exit(1);
  };
  server.once('error', onErr);
  server.listen(PORT, BIND, () => { server.removeListener('error', onErr); onListening(); });
}
startServer();

process.on('exit', () => { try { saveState(); } catch { /* ignore */ } try { if (tnc.closer) tnc.closer(); if (tnc2.closer) tnc2.closer(); } catch { /* ignore */ } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { console.log('\n停止します'); try { saveState(); } catch { /* ignore */ } try { tnc.stop(); tnc2.stop(); } catch { /* ignore */ } process.exit(0); });
module.exports = { server, HEARD_TTL };
