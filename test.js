'use strict';
const assert = require('assert');
const net = require('net');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const kiss = require('./kiss');
const ax25 = require('./ax25');
const { parse, passcode, formatPosition } = require('./aprs');
const { IGate } = require('./igate');

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('  ok  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 単体 ----------
t('KISS エンコード/デコード (FEND/FESC を含むデータ)', () => {
  const data = Buffer.from([1, 0xc0, 2, 0xdb, 3]);
  const got = [];
  const d = new kiss.Decoder((f) => got.push(f));
  d.push(kiss.encode(data).slice(0, 4));
  d.push(kiss.encode(data).slice(4));
  assert.deepStrictEqual(got[0], data);
});

t('AX.25 往復 (デジピータ + H ビット)', () => {
  const f = { src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*', 'WIDE2-1'], info: '!3539.48N/13942.10E>test' };
  const back = ax25.decode(ax25.encode(f));
  assert.deepStrictEqual(back, f);
  assert.strictEqual(ax25.toTNC2(f), 'JA1ABC-9>APRS,WIDE1-1*,WIDE2-1:!3539.48N/13942.10E>test');
  assert.deepStrictEqual(ax25.parseTNC2(ax25.toTNC2(f)), f);
});

t('パスコード計算 (既知値: N0CALL=13023)', () => assert.strictEqual(passcode('N0CALL-5'), 13023));

t('通常位置パケット', () => {
  const p = parse({ dest: 'APRS', info: '!3539.48N/13942.10E>comment' });
  assert.ok(Math.abs(p.lat - 35.658) < 1e-4 && Math.abs(p.lon - 139.70167) < 1e-4);
  assert.strictEqual(p.code, '>');
});

t('圧縮位置パケット (APRS101 の例)', () => {
  const p = parse({ dest: 'APRS', info: '=/5L!!<*e7>7P[' });
  assert.ok(Math.abs(p.lat - 49.5) < 0.01 && Math.abs(p.lon - -72.75) < 0.01, JSON.stringify(p));
});

t('Mic-E (仕様に沿った独立エンコーダで往復)', () => {
  // 35°39.48'N 139°42.10'E, 12kt, 250°
  const dest = 'ST9PP0'.length && ['3', '5', '3', '9', '4', '8'].map((d, i) => {
    const hi = i === 3 || i === 4; // N / 経度+100 (東経は E/W ビット=0。西経のみ P-Z)
    return String.fromCharCode((hi ? 80 : 48) + +d);
  }).join('');
  const info = '`' + String.fromCharCode(39 + 28, 42 + 28, 10 + 28, 1 + 28, 22 + 28, 50 + 28) + '>/' + 'x';
  const p = parse({ dest, info });
  assert.ok(Math.abs(p.lat - 35.658) < 1e-4, `lat ${p.lat}`);
  assert.ok(Math.abs(p.lon - 139.70167) < 1e-4, `lon ${p.lon}`);
  assert.strictEqual(p.speed, 12);
  // 西経は宛先6文字目が P-Z (例: 米国の局)
  const w = parse({ dest: dest.slice(0, 5) + String.fromCharCode(80 + 8), info });
  assert.ok(w.lon < 0, `west ${w.lon}`);
  assert.strictEqual(p.course, 250);
});

t('メッセージ解析 / 位置整形', () => {
  const m = parse({ dest: 'APRS', info: ':JA1XYZ   :こんにちは hello{42' });
  assert.strictEqual(m.to, 'JA1XYZ');
  assert.strictEqual(m.id, '42');
  assert.strictEqual(parse({ dest: 'APRS', info: ':JA1XYZ   :ack42' }).isAck, true);
  assert.strictEqual(formatPosition(35.658, 139.70167, 'I', '&'), '3539.48NI13942.10E&');
});

function makeGate(over = {}) {
  const cfg = { callsign: 'JA1IGT-10', gateRfToIs: true, gateIsToRf: true, txEnabled: true, rxOnly: false, beaconPath: 'WIDE1-1', gatePath: '', lat: 35.658, lon: 139.70167, ...over };
  const sentIS = [], sentRF = [];
  const g = new IGate(() => cfg, { sendIS: (l) => sentIS.push(l), sendRF: (l) => sentRF.push(l) });
  return { g, cfg, sentIS, sentRF };
}

t('聴取局の経由: 中継した局(*付き)だけ。未使用の WIDE1-1 は直接', () => {
  const { g } = makeGate();
  const base = { dest: 'APRS', info: '!3539.48N/13942.10E>x' };
  g.onRf({ ...base, src: 'JA1AAA-9', path: ['WIDE1-1'] });
  g.onRf({ ...base, src: 'JA1BBB-9', path: ['WIDE1-1*'] });
  g.onRf({ ...base, src: 'JA1CCC-9', path: ['JA1DIG-1*', 'WIDE2-1'] });
  const v = Object.fromEntries(g.heardCalls().map((h) => [h.call, h.via]));
  assert.strictEqual(v['JA1AAA-9'], '');
  assert.strictEqual(v['JA1BBB-9'], 'WIDE1-1*');
  assert.strictEqual(v['JA1CCC-9'], 'JA1DIG-1*');
});

t('RF→IS: qAR 付与、重複/TCPIP/NOGATE/サードパーティは破棄', () => {
  const { g, sentIS } = makeGate();
  const f = { src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*'], info: '!3539.48N/13942.10E>x' };
  g.onRf(f);
  g.onRf(f); // dup
  g.onRf({ ...f, info: '!3540.00N/13942.10E>y', path: ['TCPIP*'] });
  g.onRf({ ...f, info: '!3541.00N/13942.10E>y', path: ['NOGATE'] });
  g.onRf({ ...f, info: '}JA1X>APRS,TCPIP:!x' });
  assert.deepStrictEqual(sentIS, ['JA1ABC-9>APRS,WIDE1-1*,qAR,JA1IGT-10:!3539.48N/13942.10E>x']);
});

t('IS→RF: RFで聴取済み宛先のメッセージのみ サードパーティ形式でゲート', () => {
  const { g, sentRF } = makeGate();
  const line = 'JA9ZZZ>APRS,TCPIP*,qAC,T2TOKYO::JA1ABC-9 :hello{7';
  g.onIs(line); // 宛先未聴取 → 送信しない
  assert.strictEqual(sentRF.length, 0);
  g.onRf({ src: 'JA1ABC-9', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
  g.onIs(line.replace('hello', 'hi'));
  assert.strictEqual(sentRF[0], 'JA1IGT-10>APZIGW:}JA9ZZZ>APRS,TCPIP,JA1IGT-10*::JA1ABC-9 :hi{7');
  assert.ok(ax25.decode(ax25.encode(ax25.parseTNC2(sentRF[0]))), 'AX.25 化できる');
});

t('IS→RF: 送信元がRFローカルなら破棄 / 送信無効なら送らない', () => {
  const a = makeGate();
  a.g.onRf({ src: 'JA1ABC-9', dest: 'APRS', path: [], info: '>st' });
  a.g.onRf({ src: 'JA9ZZZ', dest: 'APRS', path: [], info: '>st' });
  a.g.onIs('JA9ZZZ>APRS,TCPIP*,qAC,X::JA1ABC-9 :loop');
  assert.strictEqual(a.sentRF.length, 0);
  const b = makeGate({ txEnabled: false });
  b.g.onRf({ src: 'JA1ABC-9', dest: 'APRS', path: [], info: '>st' });
  b.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1ABC-9 :x');
  assert.strictEqual(b.sentRF.length, 0);
});

t('自局宛メッセージ: ACK を同じ経路で返す', () => {
  const { g, sentIS } = makeGate();
  const got = [];
  g.on('message', (m) => got.push(m));
  g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:test msg{12');
  assert.strictEqual(got[0].text, 'test msg');
  assert.strictEqual(sentIS[0], 'JA1IGT-10>APZIGW,TCPIP*::JA5QQQ   :ack12');
});

t('ビーコン情報', () => {
  const { g } = makeGate({ comment: 'hi', symbolTable: 'I', symbolCode: '&' });
  assert.strictEqual(g.beaconInfo(), '!3539.48NI13942.10E&hi');
});

t('シンボル: 全テーブル・オーバーレイ・旧名の変換と、ルールでの一致', () => {
  const sy = require('./symbols');
  assert.ok(sy.SYMBOL_TABLE.length >= 188 && sy.SYMBOL_TABLE.filter((x) => x.std).length > 120);
  assert.deepStrictEqual(sy.normalizeKeys(['car', 'helicopter', '/x', 'bad', '\\&']), ['/>', '\\>', '/X', '/x', '\\&']);
  // 代替テーブルのキーは、オーバーレイ文字(I, 5 など)つきの局にも一致。主テーブルのキーは主テーブルだけ
  assert.ok(sy.symbolMatch(['\\&'], 'I', '&') && sy.symbolMatch(['\\&'], '\\', '&') && !sy.symbolMatch(['\\&'], '/', '&'));
  assert.ok(sy.symbolMatch(['/>'], '/', '>') && !sy.symbolMatch(['/>'], '5', '>') && sy.symbolMatch(['car'], '5', '>'));
  const x = makeGate();
  const rule = { name: 'r', type: 'any', symbols: ['\\k', '/X'], calls: '', miceMessages: [], minSpeedKmh: 0 };
  assert.ok(x.g._ruleMatches(rule, { src: 'JA1AAA' }, { code: 'k', table: 'A' }));
  assert.ok(x.g._ruleMatches(rule, { src: 'JA1AAA' }, { code: 'X', table: '/' }));
  assert.ok(!x.g._ruleMatches(rule, { src: 'JA1AAA' }, { code: 'k', table: '/' }));
});

t('送信待ち: 古い吐き出しは捨てる / 書き込みが詰まった後は吐き出しの間隔を長くする', () => {
  const x = makeGate();
  x.g.on('info-log', () => {});
  x.g.txq.push({ tnc2: 'JA1IGT-10>APZIGW:}OLD', prio: false, at: Date.now() - 61000, role: 'gate', targets: [1] });
  x.g.txq.push({ tnc2: 'JA1IGT-10>APZIGW:}NEW', prio: false, at: Date.now(), role: 'gate', targets: [1] });
  const orig = global.setTimeout; let delay = 0; global.setTimeout = (f, d, ...a) => { delay = d; return orig(f, d, ...a); };
  try {
    x.g._pump();
    assert.strictEqual(x.sentRF.length, 1); assert.ok(x.sentRF[0].includes('NEW')); assert.strictEqual(x.g.stats.gateExpired, 1); // 古い方は捨てる
    assert.strictEqual(delay, 4000); // 通常の間隔
    clearTimeout(x.g.txTimer); x.g.txTimer = null;
    x.g.noteTxStuck(); // 詰まった後
    x.g.txq.push({ tnc2: 'JA1IGT-10>APZIGW:}N2', prio: false, at: Date.now(), role: 'gate', targets: [1] });
    x.g._pump(); assert.strictEqual(delay, 10000);
    clearTimeout(x.g.txTimer); x.g.txTimer = null;
    x.g.txq.push({ tnc2: 'JA1IGT-10>APZIGW:>x', prio: true, at: Date.now(), role: 'digi', targets: [1] });
    x.g._pump(); assert.strictEqual(delay, 1000); // デジピートは、間隔を変えない
    clearTimeout(x.g.txTimer); x.g.txTimer = null;
  } finally { global.setTimeout = orig; }
});

const allTx = (x) => x.sentRF.concat(x.g.txq.map((i) => i.tnc2));
const fr = (path, extra = {}) => ({ src: 'JA1ABC-9', dest: 'APRS', path, info: '!3539.48N/13942.10E>x', ...extra });

t('デジピーター(fillin): WIDE1-1 のみ中継し、自局を挿入して WIDE1* にする', () => {
  const x = makeGate({ digipeat: true, digiMode: 'fillin' });
  x.g.onRf(fr(['WIDE1-1']));
  assert.deepStrictEqual(allTx(x), ['JA1ABC-9>APRS,JA1IGT-10*,WIDE1*:!3539.48N/13942.10E>x']);
  x.g.onRf(fr(['WIDE1-1'])); // 重複は中継しない
  assert.strictEqual(allTx(x).length, 1);
  const y = makeGate({ digipeat: true, digiMode: 'fillin' });
  y.g.onRf(fr(['WIDE1-1*', 'WIDE2-1'])); // 2ホップ目以降は担当外
  y.g.onRf(fr(['WIDE2-2'], { info: '>st' }));
  assert.strictEqual(allTx(y).length, 0);
  // 往復: 生成したパスがAX.25として正しくエンコードできH bitが保たれる
  const back = ax25.decode(ax25.encode(ax25.parseTNC2(allTx(x)[0])));
  assert.deepStrictEqual(back.path, ['JA1IGT-10*', 'WIDE1*']);
});

t('デジピーター(wide): WIDE2-2 → WIDE2-1 → WIDE2* と減算、範囲外は破棄', () => {
  const a = makeGate({ digipeat: true, digiMode: 'wide' });
  a.g.onRf(fr(['WIDE2-2']));
  assert.strictEqual(allTx(a)[0], 'JA1ABC-9>APRS,JA1IGT-10*,WIDE2-1:!3539.48N/13942.10E>x');
  const b = makeGate({ digipeat: true, digiMode: 'wide' });
  b.g.onRf(fr(['JA2DIG*', 'WIDE2-1']));
  assert.strictEqual(allTx(b)[0], 'JA1ABC-9>APRS,JA2DIG*,JA1IGT-10*,WIDE2*:!3539.48N/13942.10E>x');
  const c = makeGate({ digipeat: true, digiMode: 'wide' });
  c.g.onRf(fr(['WIDE3-3']));
  c.g.onRf(fr(['WIDE2-3'], { info: '>st' }));
  assert.strictEqual(allTx(c).length, 0);
});

t('デジピーター: 自局明示指定は中継、ループ・自局発・送信無効・OFF では中継しない', () => {
  const a = makeGate({ digipeat: true });
  a.g.onRf(fr(['JA1IGT-10']));
  assert.strictEqual(allTx(a)[0], 'JA1ABC-9>APRS,JA1IGT-10*:!3539.48N/13942.10E>x');
  const b = makeGate({ digipeat: true });
  b.g.onRf(fr(['JA1IGT-10*', 'WIDE1-1']));          // 既に自局を通過
  b.g.onRf(fr(['WIDE1-1'], { src: 'JA1IGT-10', info: '>me' })); // 自局発
  assert.strictEqual(allTx(b).length, 0);
  const c = makeGate({ digipeat: true, txEnabled: false });
  c.g.onRf(fr(['WIDE1-1']));
  const d = makeGate({ digipeat: false });
  d.g.onRf(fr(['WIDE1-1']));
  assert.strictEqual(allTx(c).length + allTx(d).length, 0);
});

t('ビーコン: インターネット側/RF側の間隔が0ならその側へは送らない', () => {
  const a = makeGate({ beaconIsMin: 30, beaconRfMin: 0 });
  a.g.beacon('both');
  assert.strictEqual(a.sentIS.length, 1); assert.strictEqual(allTx(a).length, 0);
  const b = makeGate({ beaconIsMin: 0, beaconRfMin: 30 });
  b.g.beacon('both');
  assert.strictEqual(b.sentIS.length, 0); assert.strictEqual(allTx(b).length, 1);
  const c = makeGate({ beaconIsMin: 30, beaconRfMin: 30 });
  c.g.beacon('is'); assert.strictEqual(c.sentIS.length, 1); assert.strictEqual(allTx(c).length, 0);
  c.g.beacon('rf'); assert.strictEqual(c.sentIS.length, 1); assert.strictEqual(allTx(c).length, 1);
});

t('ビーコン: 経路に空白があっても整えて送る / 不正な経路は理由を返し送らない', () => {
  const a = makeGate({ beaconIsMin: 0, beaconRfMin: 30, beaconPath: 'WIDE1-1, WIDE2-1 ' });
  a.g.beacon('rf');
  assert.strictEqual(allTx(a).length, 1);
  assert.ok(allTx(a)[0].startsWith('JA1IGT-10>APZIGW,WIDE1-1,WIDE2-1:'));
  const b = makeGate({ beaconIsMin: 0, beaconRfMin: 30, beaconPath: 'WIDE1-1,@@@' });
  const errs = []; b.g.on('error-log', (e) => errs.push(e));
  b.g.beacon('rf');
  assert.strictEqual(allTx(b).length, 0); assert.ok(/送れません/.test(errs[0]) && /送信できません/.test(b.g.lastBeacon.rf));
});

t('除外局: 受信を完全に無視（SSID指定・全SSID・前方一致）', () => {
  const x = makeGate({ excludeCalls: ['JA1ABC', 'JA2DEF-9', 'JA3*'], gateRfToIs: true });
  const f = (src) => ({ src, dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
  ['JA1ABC', 'JA1ABC-7', 'JA2DEF-9', 'JA3XYZ-1'].forEach((c) => x.g.onRf(f(c)));
  assert.strictEqual(x.sentIS.length, 0); assert.strictEqual(x.g.stats.rfRx, 0);
  ['JA2DEF-1', 'JA4ZZZ'].forEach((c) => x.g.onRf(f(c)));
  assert.strictEqual(x.sentIS.length, 2);
  x.g.onIs('JA1ABC>APRS,TCPIP*,qAC,X:!4304.00N/14130.00E>x'); assert.strictEqual(x.g.stats.isRx, 0);
});

t('PHG: 5桁目(送信回数 1〜9)を付けられる。付けるとコメントは34文字まで（PHGの後に / が付く）', () => {
  const a = makeGate({ phg: { enabled: true, power: 4, height: 20, gain: 5, dir: 0, rate: 3 }, symbolTable: '/', symbolCode: '-', comment: 'y'.repeat(60) });
  assert.strictEqual(a.g.beaconInfo(), '!3539.48N/13942.10E-PHG23503/' + 'y'.repeat(34));
});

t('PHG: ビーコンに付き（PHGの後に / が付く）、コメントは35文字まで', () => {
  const a = makeGate({ phg: { enabled: true, power: 5, height: 5, gain: 5, dir: 0 }, symbolTable: '/', symbolCode: '-', comment: 'x'.repeat(43) });
  assert.strictEqual(a.g.beaconInfo(), '!3539.48N/13942.10E-PHG2150/' + 'x'.repeat(35));
  const b = makeGate({ symbolTable: '/', symbolCode: '-', comment: 'hi' });
  assert.strictEqual(b.g.beaconInfo(), '!3539.48N/13942.10E-hi');
  const { phgDigits, phgRangeKm } = require('./aprs');
  assert.strictEqual(phgDigits(5, 5, 5, 0).code, '2150');
  assert.ok(Math.abs(phgRangeKm(5, 5, 5, 0) - 9.1) < 0.1);
});

t('DX: 直接受信の最長局を記録しステータス送信（10分間隔・リセット）', () => {
  const x = makeGate({ dxIs: true, dxRf: true, dxReset: 'hour', dxUnit: 'km' });
  const rf = (src, lat, path = [], lon = '14130.00') => x.g.onRf({ src, dest: 'APRS', path, info: `!${lat}N/${lon}E>x` });
  rf('JA6NEAR', '3530.00', [], '13930.00'); rf('JA6FAR', '3600.00'); rf('JA6DIGI', '3000.00', ['WIDE1*']); // デジ経由は除く
  assert.strictEqual(x.g.dx.call, 'JA6FAR');
  assert.ok(/^DX: JA6FAR 36\.00\.00N 141\.30\.00E \d+\.\d km \d\d:\d\d$/.test(x.g.dxText()), x.g.dxText());
  const t0 = new Date(2026, 0, 1, 10, 5, 0).getTime(); // 時刻の境目に左右されないよう固定
  assert.strictEqual(x.g.dxTick(t0), true);
  assert.ok(x.sentIS.some((l) => l.includes(':>DX: JA6FAR')));
  assert.strictEqual(allTx(x).filter((l) => l.includes(':>DX:')).length, 1);
  rf('JA6FARR', '3000.00'); // 更新されても10分は送らない
  assert.strictEqual(x.g.dxTick(t0 + 5 * 60000), false);
  assert.strictEqual(x.g.dxTick(t0 + 11 * 60000), true);
  const h = new Date(t0 + 3 * 3600000); // 時が変わったらリセット
  x.g.dxTick(h.getTime()); assert.strictEqual(x.g.dx, null);
});

t('UIflood / UItrace: エイリアスの中継と上限', () => {
  const x = makeGate({ uiFlood: 'KN', uiTrace: 'TRACE', uiLimit: 2, digipeat: true, digiMode: 'fillin' });
  const rf = (path, info = 'a') => x.g.onRf({ src: 'JA1AAA', dest: 'APRS', path, info: `!3539.48N/13942.10E>${info}` });
  rf(['KN3-3'], 'f1');
  assert.ok(allTx(x)[0].startsWith('JA1AAA>APRS,KN3-2:'), allTx(x)[0]); // 自局コールを入れない
  rf(['KN3-1'], 'f2');
  assert.ok(allTx(x)[1].startsWith('JA1AAA>APRS,KN3*:'), allTx(x)[1]);
  rf(['TRACE3-3'], 't1'); // 上限(2件/分)で見送り
  assert.strictEqual(allTx(x).length, 2);
  const y = makeGate({ uiTrace: 'TRACE', digipeat: true });
  y.g.onRf({ src: 'JA1AAA', dest: 'APRS', path: ['TRACE3-3'], info: '!3539.48N/13942.10E>t' });
  assert.ok(allTx(y)[0].startsWith('JA1AAA>APRS,JA1IGT-10*,TRACE3-2:'), allTx(y)[0]); // 自局コールを残す
});

t('メッセージ: ACKが来るまで再送し、ACKで止まる / 受信専用ではIS送信不可', () => {
  const x = makeGate({ rxOnly: false });
  const st = []; x.g.on('msg-status', (e) => st.push(e.status + ':' + e.tries));
  const r = x.g.sendMessage('JA9XYZ', 'hello', 'both', 'WIDE1-1');
  assert.strictEqual(x.sentIS.length, 1); assert.strictEqual(allTx(x).length, 1);
  const t0 = Date.now();
  x.g.msgTick(t0 + 10000); assert.strictEqual(x.sentIS.length, 1);           // まだ再送しない
  x.g.msgTick(t0 + 31000); assert.strictEqual(x.sentIS.length, 2);           // 30秒後に再送(同じID)
  assert.ok(x.sentIS[1].endsWith(`:hello{${r.id}`));
  x.g.onRf({ src: 'JA9XYZ', dest: 'APRS', path: [], info: `:JA1IGT-10:ack${r.id}` }); // ACK
  x.g.msgTick(t0 + 999999); assert.strictEqual(x.sentIS.filter((l) => l.includes(':hello{')).length, 2); // 止まる
  assert.deepStrictEqual(st, ['retry:2', 'ack:2']);
  const y = makeGate({ rxOnly: false }); const st2 = [];
  y.g.on('msg-status', (e) => st2.push(e.status));
  y.g.sendMessage('JA9XYZ', 'x', 'is');
  let now = Date.now(); for (let i = 0; i < 6; i++) { now += 300000; y.g.msgTick(now); }
  assert.deepStrictEqual(st2, ['retry', 'timeout']); // APRS-ISのみは、再送1回(計2回)で諦める
  assert.strictEqual(y.sentIS.length, 2);
  const z = makeGate({ rxOnly: false, txEnabled: true }); const st3 = [];
  z.g.on('msg-status', (e) => st3.push(e.status));
  z.g.sendMessage('JA9XYZ', 'x', 'both');
  now = Date.now(); for (let i = 0; i < 6; i++) { now += 300000; z.g.msgTick(now); }
  assert.deepStrictEqual(st3, ['retry', 'retry', 'retry', 'retry', 'timeout']); // RFを含むときは最大5回
  assert.throws(() => y.g.sendMessage('JA1IGT-10', 'x', 'is'), /自局宛/);
  assert.throws(() => makeGate({ rxOnly: true }).g.sendMessage('JA9XYZ', 'x', 'is'), /受信専用/);
});

t('メッセージ: RF経路を指定でき、不正な経路は拒否する', () => {
  const a = makeGate({ beaconPath: 'WIDE1-1' });
  const r = a.g.sendMessage('JA1ABC-9', 'hi', 'rf', ' wide1-1 , JA6XXX-1 ');
  assert.strictEqual(r.path, 'WIDE1-1,JA6XXX-1');
  assert.ok(allTx(a)[0].startsWith('JA1IGT-10>APZIGW,WIDE1-1,JA6XXX-1::JA1ABC-9 :hi{'));
  const b = makeGate({ beaconPath: 'WIDE1-1' });
  b.g.sendMessage('JA1ABC-9', 'hi', 'rf', ''); // 空欄=直接
  assert.ok(allTx(b)[0].startsWith('JA1IGT-10>APZIGW::JA1ABC-9 :hi{'));
  const c = makeGate({ beaconPath: 'WIDE1-1' });
  c.g.sendMessage('JA1ABC-9', 'hi', 'rf'); // 未指定=設定の既定
  assert.ok(allTx(c)[0].startsWith('JA1IGT-10>APZIGW,WIDE1-1::'));
  for (const bad of ['WIDE 1-1', 'TOOLONGCALL', 'WIDE1-99', 'A,B,C,D,E,F,G,H,I']) {
    assert.throws(() => makeGate().g.sendMessage('JA1ABC-9', 'hi', 'rf', bad), /経路/, bad);
  }
});

const posIs = (src, comment = 'test', extra = '') => `${src}>APRS,TCPIP*,qAC,T2X:!4304.00N/14130.00E>${comment}${extra}`;
const rule = (o) => ({ name: 'R1', calls: '', miceMessages: [], symbols: [], minSpeedKmh: 0, type: 'any', intervalMin: 30, path: '', enabled: true, ...o });

t('吐き出しルール: 旧版で「メッセージ」を選んでいたルールは、移行のときに破棄される', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'igatex.js'), 'utf8');
  assert.ok(!/RULE_TYPES = \[[^\]]*'message'/.test(src), '種別の選択肢に message がない');
  assert.ok(/o\.type === 'message'\) throw/.test(src), 'message 指定のルールは受け付けない');
});

t('吐き出しルール: メッセージ(ACKを含む)は対象外（宛先が聞こえていない局宛て）', () => {
  const x = makeGate({ isToRfRules: [rule({ calls: 'JG1PNO*' })] });
  x.g.onIs('JG1PNO-9>APY300,TCPIP*,qAC,T2TOKYO::JA1RBY   :ack76');
  x.g.onIs('JG1PNO-9>APY300,TCPIP*,qAC,T2TOKYO::JA1RBY   :hello{12');
  assert.strictEqual(x.sentRF.length, 0);
  x.g.onIs(posIs('JG1PNO-9')); // 位置情報は、ルールどおり出す
  assert.strictEqual(x.sentRF.length, 1);
});

t('吐き出しルール: コールサイン(ワイルドカード)指定でサードパーティ形式でRFへ', () => {
  const x = makeGate({ isToRfRules: [rule({ calls: 'JA1XYZ*, JA6?AA' })] });
  x.g.onIs(posIs('JA1XYZ-9'));
  x.g.onIs(posIs('JA6BAA'));
  x.g.onIs(posIs('JA1ZZZ')); // 対象外
  const tx = allTx(x);
  assert.strictEqual(tx.length, 2);
  assert.strictEqual(tx[0], 'JA1IGT-10>APZIGW:}JA1XYZ-9>APRS,TCPIP,JA1IGT-10*:!4304.00N/14130.00E>test');
  assert.ok(ax25.decode(ax25.encode(ax25.parseTNC2(tx[0]))), 'AX.25 化できる');
  assert.strictEqual(x.g.stats.ruleGated, 2);
});

// Mic-E: 宛先 P0P...=In Service。info は経度/速度のバイト(速度=10ノット程度)を含む最小形
const micEFrame = (dest, spd = 0) => `JA1MIC>${dest},TCPIP*,qAC,X:\`${String.fromCharCode(67, 70, 38, 28 + Math.floor(spd / 10), 28 + (spd % 10) * 10, 28, 62, 47)}x`;

t('吐き出しルール: Mic-Eメッセージ種別 (In Service のみ)', () => {
  const a = makeGate({ isToRfRules: [rule({ miceMessages: ['In Service'] })] });
  a.g.onIs(micEFrame('P0P948'));      // In Service
  a.g.onIs(micEFrame('PPP948').replace('JA1MIC', 'JA1OFF')); // Off Duty
  a.g.onIs(posIs('JA1PLN'));          // Mic-Eではない
  const tx = allTx(a);
  assert.strictEqual(tx.length, 1);
  assert.ok(tx[0].includes('JA1MIC'));
});

t('吐き出しルール: シンボル指定・移動中のみ(速度)・AND・速度なしは含む', () => {
  const sym = makeGate({ isToRfRules: [rule({ symbols: ['car'] })] });
  sym.g.onIs(posIs('JA1CAR', 'x'));                                 // '>' 車
  sym.g.onIs('JA1HOM>APRS,TCPIP*,qAC,X:!4304.00N/14130.00E-home');   // 家
  assert.strictEqual(allTx(sym).length, 1);
  const sp = makeGate({ isToRfRules: [rule({ minSpeedKmh: 20 })] });
  sp.g.onIs(posIs('JA1FST').replace('E>', 'E>090/030'));  // 30kt=55km/h → 対象
  sp.g.onIs(posIs('JA1SLW').replace('E>', 'E>090/005'));                          // 5kt=9km/h → 対象外
  sp.g.onIs(posIs('JA1NOS'));                                                      // 速度情報なし → 対象
  assert.deepStrictEqual(allTx(sp).map((l) => /:\}(JA1\w{3})/.exec(l)[1]), ['JA1FST', 'JA1NOS']);
  const and = makeGate({ isToRfRules: [rule({ calls: 'JA1*', symbols: ['house'] })] });
  and.g.onIs(posIs('JA1CAR'));                                  // コールは合うがシンボルが違う
  and.g.onIs('JA1HOM>APRS,TCPIP*,qAC,X:!4304.00N/14130.00E-h');  // 両方合う
  and.g.onIs('JH1HOM>APRS,TCPIP*,qAC,X:!4304.00N/14130.00E-h');  // コール不一致
  assert.strictEqual(allTx(and).length, 1);
});

t('D-PRS の受信: 経路が DSTAR* だけ・q なし・同じ局の続く位置は最初の1回だけ・同時運用は別の接続へ', () => {
  const pos = { dest: 'API51', info: '!3539.50ND13942.70E&test' };
  const { g, sentIS } = makeGate();
  g.onDprs({ ...pos, src: 'JA1AAA', path: ['DSTAR*'] });
  assert.deepStrictEqual(sentIS, ['JA1AAA>API51,DSTAR*:!3539.50ND13942.70E&test']); // qAR などは付けない
  g.onDprs({ ...pos, src: 'JA1AAA', path: ['DSTAR*'] }); // 送信中に続く位置
  g.onDprs({ ...pos, src: 'JA1BBB', path: ['DSTAR*'] }); // 別の局は送る
  g.onDprs({ ...pos, src: 'JA1CCC', path: ['WIDE1-1', 'DSTAR*'] }); // 経路が DSTAR* だけではない
  g.onDprs({ ...pos, src: 'JA1DDD', path: [] });
  assert.strictEqual(sentIS.length, 2);
  const c = makeGate({ dprs: { enabled: true, concurrent: true, callsign: 'JA1ZZZ' } }), dl = [];
  c.g.io.sendDprsIS = (l) => { dl.push(l); return true; };
  c.g.onDprs({ ...pos, src: 'JA1AAA', path: ['DSTAR*'] });
  assert.strictEqual(dl.length, 1); assert.strictEqual(c.sentIS.length, 0); // 通常のAPRS-ISへは送らない
});

t('ローカル局の範囲: デジ段数の設定（既定0＝直接聞こえた局だけ。大きくすると、その段数まで通った局も含める）', () => {
  const hear = (x, path) => x.g.onRf({ src: 'JA1HOP', dest: 'APRS', path, info: '!3539.48N/13942.10E>x' });
  const msg = (x) => x.g.onIs('JA9XYZ>APRS,TCPIP*,qAC,T2X::JA1HOP   :hi{1');
  const a = makeGate({}); hear(a, []); msg(a); assert.strictEqual(allTx(a).length, 1, '既定: 直接聞こえた局は出す');
  const b = makeGate({}); hear(b, ['JA1DIG-1*']); msg(b); assert.strictEqual(allTx(b).length, 0, '既定: 1段通った局は出さない');
  const c = makeGate({ localMaxDigis: 1 }); hear(c, ['JA1DIG-1*']); msg(c); assert.strictEqual(allTx(c).length, 1, '1段までの設定: 1段通った局は出す');
  const d = makeGate({ localMaxDigis: 1 }); hear(d, ['JA1DIG-1*', 'WIDE1*']); msg(d); assert.strictEqual(allTx(d).length, 0, '1段までの設定: 2段通った局は出さない');
});

t('NOGATE の一覧: 既定は NOGATE・RFONLY。設定で変えられ、TCPIP・TCPXX は固定', () => {
  const f = (path) => ({ src: 'JA1ABC-9', dest: 'APRS', path, info: `!3539.48N/13942.10E>${path.join('')}` });
  const a = makeGate({}); for (const p of ['NOGATE', 'RFONLY', 'TCPIP', 'TCPXX']) a.g.onRf(f([p])); a.g.onRf(f(['WIDE1-1*']));
  assert.strictEqual(a.sentIS.length, 1, '既定: NOGATE・RFONLY・TCPIP・TCPXX は出さない');
  const b = makeGate({ noGate: 'RFONLY,MYNG' }); for (const p of ['NOGATE', 'RFONLY', 'MYNG', 'TCPIP']) b.g.onRf(f([p]));
  assert.deepStrictEqual(b.sentIS.map((l) => /:.*>(\w+)$/.exec(l)[1]), ['NOGATE'], '一覧にあるものだけ出さない（NOGATE は一覧から外したので出る）。TCPIP は固定で出さない');
  const c = makeGate({ noGate: '' }); c.g.onRf(f(['NOGATE'])); c.g.onRf(f(['TCPIP'])); assert.strictEqual(c.sentIS.length, 1, '空の一覧: NOGATE は出る。TCPIP は固定');
});

t('メッセージの別枠の上限: 1・2・3分間。0 は制限なし', () => {
  const run = (over, n) => {
    const x = makeGate(over); x.g.onRf({ src: 'JA1HOP', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
    const why = []; x.g.on('packet', (e) => { if (e.dir === 'is' && e.gate && !e.gate.ok) why.push(e.gate.reason); });
    for (let i = 0; i < n; i++) x.g.onIs(`JA9XYZ>APRS,TCPIP*,qAC,T2X::JA1HOP   :m${i}{${i + 1}`);
    return { x, why };
  };
  const a = run({ msgMin1: 2 }, 4); assert.strictEqual(allTx(a.x).length, 2); assert.ok(a.why.every((r) => /1分間に2通/.test(r)), JSON.stringify(a.why));
  const b = run({ msgMin1: 0, msgMin2: 0, msgMin3: 0 }, 20); assert.strictEqual(allTx(b.x).length, 20, '0は制限なし');
  const c = run({}, 20); assert.strictEqual(allTx(c.x).length, 8, '既定の1分間の上限は8通');
  const d = run({ msgMin1: 0, msgMin2: 3, msgMin3: 0 }, 5); assert.strictEqual(allTx(d.x).length, 3); assert.ok(d.why[0].includes('2分間に3通'));
});

t('吐き出しルール: オブジェクト名・宛先アドレスの条件（* ? が使える）', () => {
  const ob = (name) => `JA9OBJ>APRS,TCPIP*,qAC,T2X:;${name.padEnd(9)}*092345z4304.00N/14130.00E>x`;
  const a = makeGate({ isToRfRules: [rule({ objects: 'HIRO*' })] });
  a.g.onIs(ob('HIROSHIMA')); a.g.onIs(ob('OTHER')); a.g.onIs(posIs('JA9POS'));
  assert.strictEqual(allTx(a).length, 1, 'オブジェクト名が合うものだけ（位置は対象外）');
  const b = makeGate({ isToRfRules: [rule({ dests: 'APDR*' })] });
  b.g.onIs('JA9AAA>APDR16,TCPIP*,qAC,T2X:!4304.00N/14130.00E>x'); b.g.onIs(posIs('JA9BBB'));
  assert.strictEqual(allTx(b).length, 1, '宛先が合うものだけ');
  const c = makeGate({ isToRfRules: [rule({ objects: 'HIRO*', calls: 'JA1*' })] });
  c.g.onIs(ob('HIROSHIMA')); assert.strictEqual(allTx(c).length, 0, '条件はすべて必要（AND）: 送り元が JA1 ではない');
});

t('IGate のステータス: 設定がONのときだけ。接続・ビーコンのたびに APRS-IS へ、LOC_CNT・MSG_CNT つき', () => {
  const off = makeGate({}); off.g.beacon('is'); assert.strictEqual(off.sentIS.length, 1, '既定オフ: ビーコンだけ');
  const on = makeGate({ igateStatus: true, localMaxDigis: 1 });
  on.g.onRf({ src: 'JA1AAA', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
  on.g.onRf({ src: 'JA1BBB', dest: 'APRS', path: ['JA1DIG*'], info: '!3539.48N/13942.10E>x' });
  on.g.onRf({ src: 'JA1CCC', dest: 'APRS', path: ['A*', 'B*', 'C*'], info: '!3539.48N/13942.10E>x' }); // 3段: ローカルに数えない
  on.g.onIs('JA9XYZ>APRS,TCPIP*,qAC,T2X::JA1AAA   :hi{1');
  on.sentIS.length = 0; on.g.beacon('is');
  assert.strictEqual(on.sentIS.length, 2);
  assert.strictEqual(on.sentIS[1], 'JA1IGT-10>APZIGW,TCPIP*:<IGATE,MSG_CNT=1,LOC_CNT=2');
  const rx = makeGate({ igateStatus: true, rxOnly: true }); rx.g.beacon('is'); assert.ok(rx.sentIS.every((l) => !l.includes('<IGATE')), '受信専用では送らない');
});

t('吐き出しルール: 同じパケットが別のiGate経由で2回届いても、RFへは1回だけ (重複の吐き出し防止)', () => {
  const x = makeGate({ isToRfRules: [rule({ calls: 'JA6IJW*' })] });
  const mic = (q) => `JA6IJW-7>S4UWR4,TCPIP*,${q}:\`C]1I-%[/>"4"}&`;
  x.g.onIs(mic('qAC,T2HAKATA')); x.g.onIs(mic('qAR,JH4QHO-2')); // 同じ中身・経路の記録だけ違う
  assert.strictEqual(allTx(x).length, 1); assert.strictEqual(x.g.stats.ruleGated, 1);
  x.g.onIs(mic('qAR,JA4XXX').replace('"4"}&', '"4#}&')); // 中身が違えば出す
  assert.strictEqual(allTx(x).length, 2);
});

t('吐き出しルール: 同じ局は制限なく出す・RF聴取済み・NOGATE・送信無効・無効ルール・条件なしは出さない', () => {
  const a = makeGate({ isToRfRules: [rule({ calls: 'JA1AAA' })] });
  a.g.onIs(posIs('JA1AAA')); a.g.onIs(posIs('JA1AAA', 'again'));
  assert.strictEqual(allTx(a).length, 2); // 同じ局の再送出間隔は設けない（制限しない）
  const b = makeGate({ isToRfRules: [rule({ calls: 'JA1AAA' })] });
  b.g.onRf({ src: 'JA1AAA', dest: 'APRS', path: [], info: '>rf' }); // RFで聞こえている
  b.g.onIs(posIs('JA1AAA'));
  assert.strictEqual(allTx(b).length, 0);
  const c = makeGate({ isToRfRules: [rule({ calls: 'JA1AAA' })] });
  c.g.onIs('JA1AAA>APRS,NOGATE,qAC,X:!4304.00N/14130.00E>x');
  assert.strictEqual(allTx(c).length, 0);
  const d = makeGate({ txEnabled: false, isToRfRules: [rule({ calls: 'JA1AAA' })] });
  d.g.onIs(posIs('JA1AAA'));
  const e = makeGate({ isToRfRules: [rule({ calls: 'JA1AAA', enabled: false }), rule({ name: 'R2' })] });
  e.g.onIs(posIs('JA1AAA'));
  assert.strictEqual(allTx(d).length + allTx(e).length, 0);
});

t('吐き出しルール: 全体レート制限(1分6件)とルール個別のRF経路', () => {
  const x = makeGate({ isToRfRules: [rule({ calls: 'JA*', path: 'WIDE1-1' })] });
  for (let i = 0; i < 10; i++) x.g.onIs(posIs(`JA1A${String.fromCharCode(65 + i)}`));
  assert.strictEqual(allTx(x).length, 6);
  assert.ok(allTx(x)[0].startsWith('JA1IGT-10>APZIGW,WIDE1-1:}'));
});

t('吐き出し局数の制御: 1/2/3分の上限、3分上限に達したら3分休止し、その後再開', () => {
  const realNow = Date.now; let T = realNow(); Date.now = () => T;
  try {
    const x = makeGate({ rateLimit: { min1: 3, min2: 4, min3: 5 }, isToRfRules: [rule({ calls: 'JA1*' })] });
    const paused = [];
    x.g.on('rate-pause', (e) => paused.push(e));
    const sent = () => allTx(x).length;
    const gate = (call) => { const before = sent(); x.g.onIs(posIs(call)); return sent() - before; };
    // 同時刻に A,B,C → 3局まで。4局目は1分間の上限
    assert.deepStrictEqual(['JA1AAA', 'JA1BBB', 'JA1CCC', 'JA1DDD'].map(gate), [1, 1, 1, 0]);
    T += 61000; // 1分経過: 1分枠は空き、2分枠は3局 → D は出せる
    assert.strictEqual(gate('JA1DDD'), 1);
    T += 1000; // 2分枠が4局 → E は2分間の上限で出せない
    assert.strictEqual(gate('JA1EEE'), 0);
    T += 63000; // 2分を超えた局が枠から外れる(合計3分窓には5局) → E を出すと3分窓が5局に達して休止
    assert.strictEqual(gate('JA1EEE'), 1);
    assert.strictEqual(paused.length, 1);
    assert.ok(x.g.rateStatus().pausedUntil > T);
    T += 10000; // 休止中は出さない
    assert.strictEqual(gate('JA1FFF'), 0);
    T += 181000; // 3分以上経過 → 再開
    assert.strictEqual(gate('JA1FFF'), 1);
    assert.strictEqual(x.g.rateStatus().pausedUntil, 0);
    // 手動で休止解除
    const y = makeGate({ rateLimit: { min1: 9, min2: 9, min3: 2 }, isToRfRules: [rule({ calls: 'JA1*' })] });
    y.g.onIs(posIs('JA1AAA')); y.g.onIs(posIs('JA1BBB'));
    assert.ok(y.g.rateStatus().pausedUntil > 0);
    y.g.resume();
    assert.strictEqual(y.g.rateStatus().pausedUntil, 0);
    y.g.onIs(posIs('JA1CCC'));
    assert.strictEqual(allTx(y).length, 3);
    // 既定値の取得と不正値のフォールバック
    assert.deepStrictEqual(makeGate({ rateLimit: { min1: 0, min2: 'x' } }).g.rateLimits({ rateLimit: { min1: 0, min2: 'x', min3: 7 } }), { min1: 6, min2: 10, min3: 7 });
  } finally { Date.now = realNow; }
});

// ---------- 結合: igatex.js + 疑似APRS-IS + 疑似TNC(KISS-TCP) ----------
// IGate のステータス(?IGATE? への返答) と、AGWPE の情報・詰まりの警告
async function statusAgwTest() {
  // --- ?IGATE? への返答 ---
  const mk = (over) => makeGate({ igateStatus: true, beaconRfMin: 30, ...over });
  const q = (x, src = 'JA1QRY') => x.g.onRf({ src, dest: 'APRS', path: [], info: '?IGATE?' });
  const a = mk({}); a.g.capsDelayMs = 0; a.g.capsAfterMs = 0;
  q(a); await sleep(150);
  const tx = allTx(a);
  assert.ok(tx.some((l) => l.startsWith('JA1IGT-10>APZIGW,WIDE1-1:!')), '位置を返す');
  assert.ok(tx.some((l) => l === 'JA1IGT-10>APZIGW,WIDE1-1:<IGATE,MSG_CNT=0,LOC_CNT=1,LOCAL=JA1QRY'), 'ステータスを返す（問い合わせた局が直接聞こえていれば LOCAL= つき）: ' + JSON.stringify(tx));
  const n0 = allTx(a).length; q(a); await sleep(100); assert.strictEqual(allTx(a).length, n0, '60秒以内の続けての問い合わせには答えない');
  const b = mk({ igateStatus: false }); b.g.capsDelayMs = 0; b.g.capsAfterMs = 0; q(b); await sleep(100); assert.strictEqual(allTx(b).length, 0, '設定オフでは答えない');
  const c = mk({ txEnabled: false }); c.g.capsDelayMs = 0; c.g.capsAfterMs = 0; q(c); await sleep(100); assert.strictEqual(allTx(c).length, 0, 'RF送信が無効なら答えない');
  console.log('  ok  IGate のステータス: ?IGATE? を聞いたら、位置と能力フレームをRFで返す（60秒に1回・設定オフ/送信無効では返さない）'); passed++;

  // --- AGWPE の情報と詰まりの警告 ---
  const agw = require('./agw');
  const run = async (agwPort, port) => {
    let outstanding = 3; const got = [];
    const srv = net.createServer((s) => {
      const d = new agw.Decoder((k, p) => {
        got.push(k);
        const reply = (kind, port2, data) => s.write(Buffer.concat([agw.header(port2, kind, data.length), data]));
        if (k === 'R') { const b = Buffer.alloc(8); b.writeUInt32LE(2013, 0); b.writeUInt32LE(415, 4); reply('R', 0, b); }
        if (k === 'G') reply('G', 0, Buffer.from('2;Port1 test radio;Port2 test modem;\0', 'latin1'));
        if (k === 'y') { const b = Buffer.alloc(4); b.writeUInt32LE(outstanding, 0); reply('y', p, b); }
      });
      s.on('data', (b) => d.push(b));
    }).listen(0);
    await sleep(50);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igate-g-')), cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ callsign: 'JA1IGT-10', isHost: '127.0.0.1', isPort: 1, isAutoConnect: false, tnc: { type: 'agw', host: '127.0.0.1', port: srv.address().port, agwPort }, tnc2: { type: 'none' } }));
    const proc = spawn(process.execPath, [path.join(__dirname, 'igatex.js'), '--port', String(port), '--config', cfgPath], { stdio: 'ignore', env: { ...process.env, IGATE_AGW_POLL_MS: '150', IGATE_AGW_STUCK_MS: '500' } });
    const get = (p) => new Promise((res, rej) => http.get(`http://127.0.0.1:${port}` + p, (r) => { let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(s)); }).on('error', rej));
    const state = async () => JSON.parse(await get('/api/state')).tncStats.agw;
    try {
      await sleep(1500);
      const s1 = await state();
      assert.ok(got.includes('R') && got.includes('G') && got.includes('y'), 'バージョン・ポート一覧・送信待ちを聞く: ' + got.join(''));
      assert.strictEqual(s1.version, '2013.415'); assert.deepStrictEqual(s1.ports, ['Port1 test radio', 'Port2 test modem']);
      if (agwPort === 0) {
        assert.ok(!s1.portMissing);
        await sleep(900);
        const s2 = await state(); assert.strictEqual(s2.outstanding, 3); assert.strictEqual(s2.stuck, true, '送信待ちが減らなければ警告');
        outstanding = 0; await sleep(500);
        const s3 = await state(); assert.strictEqual(s3.stuck, false, '送信待ちがなくなれば警告は消える'); assert.strictEqual(s3.outstanding, 0);
      } else assert.strictEqual(s1.portMissing, true, '存在しない無線ポートの番号は警告');
    } finally { proc.kill(); srv.close(); }
  };
  await run(0, 18141);
  console.log('  ok  AGWPE: バージョンと無線ポートの一覧を表示し、送信待ちが減らないときは警告（勝手なつなぎ直しはしない）'); passed++;
  await run(5, 18142);
  console.log('  ok  AGWPE: 存在しない無線ポートの番号を警告する'); passed++;
}

// ---------- AGWPE に無線機が2台 (Port1・Port2): 1つのコールサインで両方を使う ----------
async function multiPortTest() {
  const agw = require('./agw');
  // ルールの「出すポート」は、キューへ meta で渡される
  { const sent = [];
    const g = new IGate(() => ({ callsign: 'JA1IGT-10', gateRfToIs: true, gateIsToRf: false, txEnabled: true, beaconPath: 'WIDE1-1', gatePath: '', lat: 35.658, lon: 139.70167,
      isToRfRules: [{ name: 'r2', calls: 'JA9RRR*', objects: '', dests: '', miceMessages: [], symbols: [], minSpeedKmh: 0, type: 'any', path: '', port: 2, enabled: true }] }),
    { sendIS: () => {}, sendRF: (l, role, targets, meta) => sent.push({ l, role, meta }) });
    g.onIs('JA9RRR-9>APRS,TCPIP*,qAC,T2X:!3539.48N/13942.10E>x');
    await sleep(50);
    assert.ok(sent.length === 1 && sent[0].meta && sent[0].meta.rxPort === 2, JSON.stringify(sent));
  }
  const got = [], isLines = [];
  const isServer = net.createServer((s) => {
    s.write('# aprsc fake\r\n'); let buf = '';
    s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); isLines.push(line); if (line.startsWith('user ')) s.write(`# logresp ${line.split(' ')[1]} verified, server T2TEST\r\n`); } });
  }).listen(0);
  let aSock = null;
  const aServer = net.createServer((s) => { aSock = s; s.on('error', () => {}); const d = new agw.Decoder((k, port, data) => { if (k === 'K') got.push({ port, f: ax25.decode(data) }); }); s.on('data', (b) => d.push(b)); }).listen(0);
  await sleep(100);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igate-mp-')), cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ callsign: 'JA1IGT-10', isHost: '127.0.0.1', isPort: isServer.address().port, filter: 'm/50',
    tnc: { type: 'agw', host: '127.0.0.1', port: aServer.address().port, agwPort: 0, agwPortB: 1, digi: false }, tnc2: { type: 'none' },
    lat: 35.658, lon: 139.7, beaconIsMin: 0, beaconRfMin: 0, gateIsToRf: true, txEnabled: true }));
  const proc = spawn(process.execPath, [path.join(__dirname, 'igatex.js'), '--port', '18095', '--no-open', '--config', cfgPath], { stdio: 'ignore' });
  const get = (p) => new Promise((res, rej) => http.get('http://127.0.0.1:18095' + p, (r) => { let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(s)); }).on('error', rej));
  const post = (p, obj) => new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port: 18095, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (x) => { let s = ''; x.on('data', (d) => (s += d)); x.on('end', () => res({ code: x.statusCode, body: s })); }); r.on('error', rej); r.end(JSON.stringify(obj)); });
  const rx = (port, src, info) => { const fr = ax25.encode({ src, dest: 'APRS', path: ['WIDE1-1*'], info }); aSock.write(Buffer.concat([agw.header(port, 'K', fr.length + 1), Buffer.from([0]), Buffer.from(fr)])); };
  try {
    await sleep(1800);
    rx(0, 'JA1AAA-9', '!3539.48N/13942.10E>p0'); rx(1, 'JA1BBB-9', '!3539.48N/13942.10E>p1'); rx(2, 'JA1CCC-9', '!3539.48N/13942.10E>p2');
    await sleep(500);
    assert.ok(isLines.some((l) => l.includes('>p0')) && isLines.some((l) => l.includes('>p1')), '2つのポートで聞こえたものが、どちらも APRS-IS へ: ' + JSON.stringify(isLines));
    assert.ok(!isLines.some((l) => l.includes('>p2')), '設定していないポートは無視');
    const st = JSON.parse(await get('/api/state')).tncStats.agw;
    assert.deepStrictEqual(st.rxPorts, [1, 1]); assert.deepStrictEqual(st.radioPorts, [1, 2]);
    // 局宛のメッセージは、その局が最後に聞こえたポートだけから出る。聞こえていない局宛は、両方
    const until = async (n) => { for (let i = 0; i < 90 && got.length < n; i++) await sleep(100); await sleep(200); }; // 送信は4秒おき
    got.length = 0;
    await post('/api/message', { to: 'JA1BBB-9', text: 'hi', via: 'rf' }); await until(1);
    assert.deepStrictEqual(got.map((x) => x.port), [1], 'Port2 で聞こえた局宛は Port2 だけ: ' + JSON.stringify(got.map((x) => x.port)));
    got.length = 0;
    await post('/api/message', { to: 'JA1AAA-9', text: 'hi', via: 'rf' }); await until(1);
    assert.deepStrictEqual(got.map((x) => x.port), [0], 'Port1 で聞こえた局宛は Port1 だけ');
    got.length = 0;
    await post('/api/message', { to: 'JA9XYZ', text: 'hi', via: 'rf' }); await until(2);
    assert.deepStrictEqual(got.map((x) => x.port).sort(), [0, 1], '聞こえたポートが分からない局宛は両方');
    // ルールの port は保存される
    const sv = await post('/api/rules', { action: 'save', n: 1, rule: { name: 'p2', calls: 'JA1ZZZ*', port: 2, enabled: true } });
    assert.strictEqual(sv.code, 200, sv.body); assert.strictEqual(JSON.parse(sv.body).rules.find((r) => r.name === 'p2').port, 2);
  } finally { proc.kill(); aServer.close(); isServer.close(); }
  console.log('  ok  AGWPE の2つの無線ポート: 両方で受信 / 局宛はその局が聞こえたポートへ / ルールごとに出すポートを選べる'); passed++;
}

// ---------- APRS-IS: ダメなサーバーは、潔く次のサーバーへ入れ替える (行ったり来たりしない) ----------
async function failoverTest() {
  const run = async (mainFlaky, port) => {
    let cm = 0, cs = 0;
    const mk = (mode, onConn) => { let nth = 0; return net.createServer((s) => {
      onConn(); nth++; s.write('# aprsc fake\r\n'); let buf = '';
      s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line.startsWith('user ')) { s.write(`# logresp ${line.split(' ')[1]} verified, server T2TEST\r\n`); if (mode === 'quick') setTimeout(() => s.destroy(), 300); else if (mode === 'once' && nth === 1) setTimeout(() => s.destroy(), 2500); } } });
      s.on('error', () => {});
    }).listen(0); };
    // mainFlaky: 主はつながってもすぐ切れる / それ以外: 主は、2.5秒つながってから1回だけ切れる(=しばらくつながっていた扱い)
    const main = mk(mainFlaky ? 'quick' : 'once', () => cm++), sub = mk('ok', () => cs++);
    await sleep(100);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igate-fo-')), cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ callsign: 'JA1IGT-10', isHost: '127.0.0.1', isPort: main.address().port, isServers: [`127.0.0.1:${main.address().port}`, `localhost:${sub.address().port}`, ''], beaconIsMin: 0, tnc: { type: 'none' }, tnc2: { type: 'none' } }));
    const proc = spawn(process.execPath, [path.join(__dirname, 'igatex.js'), '--port', String(port), '--no-open', '--config', cfgPath], { stdio: 'ignore', env: { ...process.env, IGATE_IS_QUICK_MS: '1000' } });
    try {
      await sleep(mainFlaky ? 5000 : 8500);
      if (mainFlaky) { assert.strictEqual(cm, 1, `すぐ切れる主は、1回で見切って副へ入れ替える (${cm})`); assert.strictEqual(cs, 1, `副につないで、そのまま使う (${cs})`); }
      else { assert.strictEqual(cm, 2, `しばらくつながっていた主が切れたら、まず同じ主へつなぎ直す (${cm})`); assert.strictEqual(cs, 0, `副へは行かない (${cs})`); }
      await sleep(3000);
      if (mainFlaky) { assert.strictEqual(cm, 1, '副がつながっているあいだは、主へ戻らない'); assert.strictEqual(cs, 1); }
    } finally { proc.kill(); main.close(); sub.close(); }
  };
  await run(true, 18092);
  console.log('  ok  APRS-IS: すぐ切れる主は、1回で副へ入れ替えて、そのまま使う（主へ戻らない）'); passed++;
  await run(false, 18089);
  console.log('  ok  APRS-IS: しばらくつながっていたサーバーが切れたときは、同じサーバーへつなぎ直す'); passed++;
}

async function integration() {
  const isLines = [];
  const isServer = net.createServer((s) => {
    s.write('# aprsc fake\r\n');
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        isLines.push(line);
        if (line.startsWith('user ')) s.write(`# logresp ${line.split(' ')[1]} verified, server FAKE\r\n`);
      }
    });
  }).listen(0);
  let tncSock = null;
  const tncRx = [];
  const tncServer = net.createServer((s) => {
    tncSock = s;
    const d = new kiss.Decoder((b) => tncRx.push(ax25.decode(b)));
    s.on('data', (b) => d.push(b));
  }).listen(0);
  await sleep(100);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igate-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    callsign: 'JA1IGT-10', isHost: '127.0.0.1', isPort: isServer.address().port, filter: 'm/50',
    tnc: { type: 'tcp', host: '127.0.0.1', port: tncServer.address().port },
    lat: 35.658, lon: 139.7, beaconIsMin: 0, beaconRfMin: 0, gateIsToRf: true, txEnabled: true,
  }));
  const proc = spawn(process.execPath, [path.join(__dirname, 'igatex.js'), '--port', '18089', '--config', cfgPath], { stdio: 'ignore' });
  const get = (p) => new Promise((res, rej) => http.get('http://127.0.0.1:18089' + p, (r) => { let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res({ code: r.statusCode, body: s })); }).on('error', rej));
  const post = (p, obj) => new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: 18089, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (x) => { let s = ''; x.on('data', (d) => (s += d)); x.on('end', () => res({ code: x.statusCode, body: JSON.parse(s) })); });
    r.on('error', rej); r.end(JSON.stringify(obj));
  });
  try {
    await sleep(1500);
    assert.ok(isLines[0].startsWith('user JA1IGT-10 pass 13023') === false, 'passcode が自動計算されている');
    assert.ok(isLines[0].replace(/pass \d+/, 'pass N') === `user JA1IGT-10 pass N vers iGateX ${require('./package.json').version} filter m/50 g/JA1IGT*`, isLines[0]);
    // TNC → relay → IS
    tncSock.write(kiss.encode(ax25.encode({ src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*'], info: '!3539.48N/13942.10E>from rf' })));
    await sleep(500);
    assert.ok(isLines.includes('JA1ABC-9>APRS,WIDE1-1*,qAR,JA1IGT-10:!3539.48N/13942.10E>from rf'), JSON.stringify(isLines));
    // 状態API
    const st = JSON.parse((await get('/api/state')).body);
    assert.strictEqual(st.status.is.state, 'connected');
    assert.strictEqual(st.status.tnc.state, 'connected');
    assert.strictEqual(st.stats.rfToIs, 1);
    assert.strictEqual((await get('/')).code, 200);
    // UI → RF メッセージ
    const r = await post('/api/message', { to: 'JA9XYZ', text: 'こんにちは'.length ? 'hello' : '', via: 'rf' });
    assert.strictEqual(r.code, 200);
    await sleep(500);
    assert.strictEqual(tncRx.length, 1);
    assert.strictEqual(tncRx[0].info.startsWith(':JA9XYZ   :hello{'), true);
    // 不正入力
    assert.strictEqual((await post('/api/message', { to: '!!', text: 'x', via: 'is' })).code, 400);
    console.log('  ok  結合: TNC→IS ゲート / 状態API / UI→RF メッセージ送信 ');
    passed++;
  } finally {
    proc.kill();
    isServer.close(); tncServer.close();
    if (tncSock) tncSock.destroy();
  }
}

// ---------- デュアルTNC / AGWPE ----------
function agwUnitTest() {
  const agw = require('./agw');
  const raw = ax25.encode({ src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*'], info: '>x' });
  const got = [];
  const d = new agw.Decoder((k, port, data) => got.push({ k, port, data }));
  const f = agw.encodeTx(raw, 1);
  d.push(f.slice(0, 10)); d.push(f.slice(10));
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].k, 'K'); assert.strictEqual(got[0].port, 1);
  assert.deepStrictEqual(got[0].data, Buffer.from(raw));
  assert.strictEqual(agw.registerRaw()[4], 'k'.charCodeAt(0));
  console.log('  ok  AGWPE: フレームの組み立て/分解'); passed++;
}
function dualGateTest() {
  const cfg = { callsign: 'JA1IGT-10', gateRfToIs: true, gateIsToRf: true, txEnabled: true, rxOnly: false, beaconPath: 'WIDE1-1', gatePath: '', lat: 35.658, lon: 139.70167, station2: { callsign: 'JA1IGT-5', gateRfToIs: true, gateIsToRf: true, txEnabled: true, rxOnly: false, beaconPath: 'WIDE1-1', gatePath: '', lat: 35.658, lon: 139.70167 } };
  const sentIS = [], sentRF = [];
  const g = new IGate(() => cfg, { sendIS: (l) => sentIS.push(l), sendRF: (l, role, targets) => sentRF.push({ l, role, targets }) });
  const f = { src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*'], info: '!3539.48N/13942.10E>x' };
  g.onRf(f, 1); g.onRf(f, 2); // 同じパケットを両方のTNCで受信 → APRS-IS へは1回だけ
  assert.strictEqual(sentIS.length, 1);
  const h = g.heardCalls().find((x) => x.call === 'JA1ABC-9');
  assert.ok(h);
  g.onRf({ src: 'JA1DDD-7', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 2);
  const h2 = g.heardCalls().find((x) => x.call === 'JA1DDD-7');
  assert.strictEqual(h2.tnc, 2);
  // TNC2だけで聞こえた局宛のメッセージは TNC2 へだけ出す (吐き出しの役割)
  g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1');
  assert.strictEqual(sentRF.filter((x) => x.l.includes(':JA1DDD-7 :hi')).length, 0); // TNC1側のISでは出さない
  g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1', 2);
  const tx = sentRF.filter((x) => x.l.includes(':JA1DDD-7 :hi'));
  assert.ok(tx.length >= 1, JSON.stringify(sentRF));
  assert.strictEqual(tx[0].role, 'gate');
  assert.deepStrictEqual(tx[0].targets, [2]);
  console.log('  ok  デュアルTNC: 重複はIS 1回 / 受信したTNCの表示 / 宛先局の聞こえたTNCへだけ吐き出し'); passed++;
}
async function dualTest() {
  const agw = require('./agw');
  const isLines = [];
  const isServer = net.createServer((s) => {
    s.write('# aprsc fake\r\n');
    let buf = '';
    s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); isLines.push(line); if (line.startsWith('user ')) s.write(`# logresp ${line.split(' ')[1]} verified, server FAKE\r\n`); } });
  }).listen(0);
  let kSock = null, aSock = null; const kRx = [], aRx = [], aKinds = [];
  const kServer = net.createServer((s) => { kSock = s; const d = new kiss.Decoder((b) => kRx.push(ax25.decode(b))); s.on('data', (b) => d.push(b)); }).listen(0);
  const aServer = net.createServer((s) => { aSock = s; const d = new agw.Decoder((k, port, data) => { aKinds.push(k); if (k === 'K') aRx.push(ax25.decode(data)); }); s.on('data', (b) => d.push(b)); }).listen(0);
  await sleep(100);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igate-d-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    callsign: 'JA1IGT-10', isHost: '127.0.0.1', isPort: isServer.address().port, filter: 'm/50',
    tnc: { type: 'tcp', host: '127.0.0.1', port: kServer.address().port, digi: false },
    tnc2: { type: 'agw', host: '127.0.0.1', port: aServer.address().port, agwPort: 0 },
    station2: { callsign: 'JA1IGT-5', passcode: '-1', isHost: '127.0.0.1', isPort: isServer.address().port, filter: 'm/50', isAutoConnect: true },
    lat: 35.658, lon: 139.7, beaconIsMin: 0, beaconRfMin: 0, gateIsToRf: true, txEnabled: true,
  }));
  const proc = spawn(process.execPath, [path.join(__dirname, 'igatex.js'), '--port', '18091', '--config', cfgPath], { stdio: 'ignore' });
  const get = (p) => new Promise((res, rej) => http.get('http://127.0.0.1:18091' + p, (r) => { let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(s)); }).on('error', rej));
  const post = (p, obj) => new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port: 18091, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (x) => { let s = ''; x.on('data', (d) => (s += d)); x.on('end', () => res({ code: x.statusCode, body: s })); }); r.on('error', rej); r.end(JSON.stringify(obj)); });
  try {
    await sleep(1800);
    assert.ok(aKinds.includes('k'), 'AGWPE へ生フレーム受信の登録');
    const st = JSON.parse(await get('/api/state'));
    assert.strictEqual(st.status.tnc.state, 'connected');
    assert.strictEqual(st.status.tnc2.state, 'connected');
    // AGWPE 側で受信 → IS (qAR)
    const frame = ax25.encode({ src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1*'], info: '!3539.48N/13942.10E>agw' });
    aSock.write(Buffer.concat([agw.header(0, 'K', frame.length + 1), Buffer.from([0]), Buffer.from(frame)]));
    await sleep(400);
    assert.ok(isLines.some((l) => l.startsWith('user JA1IGT-5 ')), JSON.stringify(isLines)); // TNC2用のIS接続は、TNC2のコールで入る
    // 同じパケットが KISS 側でも聞こえた → それぞれのTNCが自分のIS接続へ送る (重複はAPRS-ISサーバ側で除かれる)
    kSock.write(kiss.encode(frame));
    await sleep(400);
    assert.strictEqual(isLines.filter((l) => l.includes('>agw')).length, 2, JSON.stringify(isLines));
    assert.strictEqual(isLines.filter((l) => l.includes('>agw') && l.includes('qAR,JA1IGT-5:')).length, 1, JSON.stringify(isLines));
    // 無線ポート違いは無視
    const f2 = ax25.encode({ src: 'JA1ZZZ-9', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>p1' });
    aSock.write(Buffer.concat([agw.header(1, 'K', f2.length + 1), Buffer.from([0]), Buffer.from(f2)]));
    await sleep(300);
    assert.strictEqual(isLines.filter((l) => l.includes('>p1')).length, 0);
    // 送信: TNC1のコールで出すメッセージは TNC1 だけに出る (TNC2は自分のコールの分だけ)
    const r = await post('/api/message', { to: 'JA9XYZ', text: 'hello', via: 'rf' });
    assert.strictEqual(r.code, 200);
    await sleep(500);
    assert.strictEqual(aRx.length, 0);
    assert.strictEqual(kRx.length, 1);
    assert.ok(kRx[0].info.startsWith(':JA9XYZ   :hello{'));
    // 同じ名前のシリアルポートを両方に指定すると拒否
    const bad = await post('/api/config', { tnc: { type: 'serial', path: 'COM9' }, tnc2: { type: 'serial', path: 'COM9' } });
    assert.strictEqual(bad.code, 400, bad.body);
    // TNC2の「TNCに接続」「切断」は、TNC1と独立に使える
    assert.strictEqual((await post('/api/tnc', { action: 'disconnect', n: 2 })).code, 200); await sleep(500);
    let s2 = JSON.parse(await get('/api/state')); assert.strictEqual(s2.status.tnc2.state, 'off'); assert.strictEqual(s2.status.tnc.state, 'connected');
    const rc = await post('/api/tnc', { action: 'connect', n: 2, tnc: { type: 'agw', host: '127.0.0.1', port: aServer.address().port } });
    assert.strictEqual(rc.code, 200, rc.body); await sleep(1500);
    s2 = JSON.parse(await get('/api/state')); assert.strictEqual(s2.status.tnc2.state, 'connected');
    console.log('  ok  結合: KISS-TCP + AGWPE の2TNC / 重複はIS 1回 / 役割ごとの送信'); passed++;
  } finally {
    proc.kill(); isServer.close(); kServer.close(); aServer.close();
    if (kSock) kSock.destroy(); if (aSock) aSock.destroy();
  }
}

async function splitGateTest() {
  const mk = (over) => {
    const cfg = { station2: { digipeat: true, digiMode: 'fillin', isToRfRules: [rule({ calls: 'JA1RRR*' })], callsign: 'JA1IGT-5', lat: 35.7, lon: 139.8, symbolTable: '/', symbolCode: '-', comment: 'tnc2' }, callsign: 'JA1IGT-10', gateRfToIs: true, gateIsToRf: true, txEnabled: true, rxOnly: false, beaconPath: 'WIDE1-1', gatePath: '', beaconRfMin: 30, beaconIsMin: 30, digipeat: true, digiMode: 'fillin', lat: 35.658, lon: 139.70167, comment: 'tnc1', ...over };
    const sentIS = [], sentIS2 = [], sentRF = [];
    const g = new IGate(() => cfg, { sendIS: (l) => sentIS.push(l), sendIS2: (l) => sentIS2.push(l), sendRF: (l, role, targets) => sentRF.push({ l, role, targets }) });
    return { g, cfg, sentIS, sentIS2, sentRF };
  };
  const all = (x) => x.sentRF.concat(x.g.txq.map((q) => ({ l: q.tnc2, role: q.role, targets: q.targets }))); // 送信間隔の待ち行列も含める
  // ビーコン: TNC1はTNC1のコール、TNC2はTNC2のコール・位置・コメント。ISへはTNC1のコールだけ
  let x = mk();
  x.g.beacon('both', 1); x.g.beacon('both', 2);
  const b1 = all(x).find((r) => r.l.startsWith('JA1IGT-10>')), b2 = all(x).find((r) => r.l.startsWith('JA1IGT-5>'));
  assert.ok(b1 && b2, JSON.stringify(all(x)));
  assert.deepStrictEqual(b1.targets, [1]); assert.deepStrictEqual(b2.targets, [2]);
  assert.ok(b2.l.includes('tnc2') && b1.l.includes('tnc1'));
  assert.strictEqual(x.sentIS.filter((l) => l.startsWith('JA1IGT-5')).length, 0);
  assert.ok(x.sentIS2.some((l) => l.startsWith('JA1IGT-5>') && l.includes('tnc2')), JSON.stringify(x.sentIS2)); // TNC2用のIS接続へ、TNC2のコールのビーコン
  // TNC2で聞いたWIDE1-1は、TNC2のコールでTNC2へだけデジピート。ISへの qAR は TNC1 のコール
  x = mk();
  x.g.onRf({ src: 'JA1ABC-9', dest: 'APRS', path: ['WIDE1-1'], info: '!3539.48N/13942.10E>x' }, 2);
  const dg = all(x).find((r) => r.role === 'digi');
  assert.ok(dg && dg.l.includes('JA1IGT-5*'), JSON.stringify(all(x)));
  assert.deepStrictEqual(dg.targets, [2]);
  assert.ok(x.sentIS2[0].includes('qAR,JA1IGT-5:'), x.sentIS2[0]); assert.strictEqual(x.sentIS.length, 0); // TNC2で聞いたものは、TNC2用のIS接続へ (qAR はTNC2のコール)
  // TNC2のコール宛メッセージをTNC2で受けると、TNC2のコールのACKをTNC2へ返す
  x = mk({ autoReply: false });
  x.g.onRf({ src: 'JA1ABC-9', dest: 'APRS', path: [], info: ':JA1IGT-5 :hi{7' }, 2);
  const ack = all(x).find((r) => r.l.includes(':ack7'));
  assert.ok(ack && ack.l.startsWith('JA1IGT-5>'), JSON.stringify(all(x)));
  assert.deepStrictEqual(ack.targets, [2]);
  // IS→RF 吐き出し: TNC2だけで聞こえた局宛は、TNC2のコールで出す
  x = mk();
  x.g.onRf({ src: 'JA1DDD-7', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 2);
  x.g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1'); // TNC1用のIS接続から来ても、TNC2でしか聞こえない局宛は出さない
  assert.strictEqual(all(x).filter((r) => r.role === 'gate').length, 0);
  x.g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1', 2);
  const gt = all(x).find((r) => r.role === 'gate');
  assert.ok(gt && gt.l.startsWith('JA1IGT-5>') && gt.l.includes('JA1IGT-5*'), JSON.stringify(all(x)));
  assert.deepStrictEqual(gt.targets, [2]);
  // 吐き出しルールはTNCごとに別: TNC2用のルールは、TNC2用のIS接続から来た局に、TNC2のコールで当てはまる
  x = mk();
  x.g.onIs(posIs('JA1RRR-1'), 1); // TNC1側のルールは空 → 出ない
  assert.strictEqual(all(x).filter((r) => r.role === 'gate').length, 0);
  x.g.onIs(posIs('JA1RRR-1'), 2);
  const rg = all(x).find((r) => r.role === 'gate');
  assert.ok(rg && rg.l.startsWith('JA1IGT-5>') && rg.l.includes('JA1RRR-1>'), JSON.stringify(all(x)));
  assert.deepStrictEqual(rg.targets, [2]);
  // 同じパケットが、TNC1用とTNC2用の両方のIS接続から届き、両方のルールに当てはまるときは、TNCごとに1回ずつ出す (一方が他方を「重複」にしない)
  x = mk({ isToRfRules: [rule({ calls: 'JA1RRR*' })] });
  x.g.onIs(posIs('JA1RRR-1'), 1); x.g.onIs(posIs('JA1RRR-1'), 2);
  assert.deepStrictEqual(all(x).filter((r) => r.role === 'gate').map((r) => r.targets).sort(), [[1], [2]], JSON.stringify(all(x)));
  x.g.onIs(posIs('JA1RRR-1'), 1); x.g.onIs(posIs('JA1RRR-1'), 2); // 同じTNCへ、続けて同じものは、出さない
  assert.strictEqual(all(x).filter((r) => r.role === 'gate').length, 2);
  // メッセージの吐き出しも同じ: 両方のTNCで聞こえている局宛は、TNCごとに1回ずつ
  x = mk();
  x.g.onRf({ src: 'JA1DDD-7', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 1);
  x.g.onRf({ src: 'JA1DDD-7', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 2);
  x.g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1', 1); x.g.onIs('JA1XYZ>APRS,TCPIP*,qAC,T2TEST::JA1DDD-7 :hi{1', 2);
  assert.deepStrictEqual(all(x).filter((r) => r.role === 'gate').map((r) => r.targets).sort(), [[1], [2]], JSON.stringify(all(x)));
  // TNC1のRFで聞こえている局は、TNC2の吐き出しから除外しない (逆も同じ)
  x = mk();
  x.g.onRf({ src: 'JA1RRR-1', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 1);
  x.g.onIs(posIs('JA1RRR-1'), 2);
  assert.ok(all(x).some((r) => r.role === 'gate' && r.l.includes('JA1RRR-1>')), JSON.stringify(all(x)));
  x = mk();
  x.g.onRf({ src: 'JA1RRR-1', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>y' }, 2);
  x.g.onIs(posIs('JA1RRR-1'), 2);
  assert.strictEqual(all(x).filter((r) => r.role === 'gate').length, 0); // 同じTNCで聞こえている局は出さない
  // クエリ(?APRSD)は、来たTNCで直接聞こえている局だけを、そのTNCへ返す (TNCは1対1)
  x = mk({ autoReply: false });
  x.g.onRf({ src: 'JA1AAA-1', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>a' }, 1);
  x.g.onRf({ src: 'JA1BBB-2', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>b' }, 2);
  x.g.onRf({ src: 'JA1QQQ-3', dest: 'APRS', path: [], info: ':JA1IGT-5 :?APRSD' }, 2);
  await sleep(1300);
  const dq = all(x).find((r) => r.l.includes('Directs='));
  assert.ok(dq && dq.l.startsWith('JA1IGT-5>') && dq.l.includes('JA1BBB-2') && !dq.l.includes('JA1AAA-1'), JSON.stringify(all(x)));
  assert.deepStrictEqual(dq.targets, [2]);
  // 同じ相手が、TNC1とTNC2へ続けて同じクエリを送っても、どちらにも答える (60秒制限もTNCごと)
  x = mk({ autoReply: false });
  x.g.onRf({ src: 'JA1QQQ-3', dest: 'APRS', path: [], info: ':JA1IGT-10:?PING?' }, 1);
  x.g.onRf({ src: 'JA1QQQ-3', dest: 'APRS', path: [], info: ':JA1IGT-5 :?PING?' }, 2);
  await sleep(1300);
  assert.ok(all(x).some((r) => r.l.startsWith('JA1IGT-10>') && r.targets && r.targets[0] === 1), JSON.stringify(all(x)));
  assert.ok(all(x).some((r) => r.l.startsWith('JA1IGT-5>') && r.targets && r.targets[0] === 2), JSON.stringify(all(x)));
  // DX: TNC1とTNC2で別々に記録・送信 (ISもTNC別、コールもTNC別)
  x = mk(); x.cfg.dxIs = true; x.cfg.station2.dxIs = true;
  x.g.onRf({ src: 'JA1AAA-1', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>a' }, 1);
  x.g.onRf({ src: 'JA1BBB-2', dest: 'APRS', path: [], info: '!3600.00N/14000.00E>b' }, 2);
  assert.ok(x.g.dxTextN(1).includes('JA1AAA-1') && !x.g.dxTextN(1).includes('JA1BBB-2'), x.g.dxTextN(1));
  assert.ok(x.g.dxTextN(2).includes('JA1BBB-2') && !x.g.dxTextN(2).includes('JA1AAA-1'), x.g.dxTextN(2));
  x.g.dxTick(Date.now());
  assert.ok(x.sentIS.some((l) => l.startsWith('JA1IGT-10>') && l.includes('DX: JA1AAA-1')), JSON.stringify(x.sentIS));
  assert.ok(x.sentIS2.some((l) => l.startsWith('JA1IGT-5>') && l.includes('DX: JA1BBB-2')), JSON.stringify(x.sentIS2));
  console.log('  ok  TNC2独立: ビーコン/デジピート/ACK/吐き出しがTNCごとのコール・位置で出る'); passed++;
}

async function bundleTest() {
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'build.js'), '--bundle-only']);
  assert.strictEqual(r.status, 0, String(r.stderr));
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'igate-b-')), 'config.json');
  const proc = spawn(process.execPath, [path.join(__dirname, 'dist', 'igatex-bundle.js'), '--port', '18099', '--config', cfg], { stdio: 'ignore' });
  try {
    await sleep(1200);
    const code = await new Promise((res, rej) => http.get('http://127.0.0.1:18099/', (x) => { x.resume(); res(x.statusCode); }).on('error', rej));
    assert.strictEqual(code, 200);
    console.log('  ok  単一ファイルのバンドルが起動しUIを返す');
    passed++;
  } finally { proc.kill(); }
}

async function autoReplyTest() {
  // KISS: 無線機が終わりのFENDを付けなくても、受信が途切れたらフレームを確定する (次の受信まで待たされない)
  const kd = [], dd = new kiss.Decoder((f) => kd.push(f));
  const payload = Buffer.from([1, 2, 3, 4]), enc = kiss.encode(payload);
  dd.push(enc.slice(0, enc.length - 1)); // 終わりのFENDなし
  assert.strictEqual(kd.length, 0);
  await sleep(450);
  assert.deepStrictEqual(kd, [payload]); assert.strictEqual(dd.idleEmits, 1);
  dd.push(enc); await sleep(450); // 普通に終わりのFENDがあれば、待たずに確定し、タイマーでは確定しない
  assert.strictEqual(kd.length, 2); assert.strictEqual(dd.idleEmits, 1);
  passed++; console.log('  ok  KISS: 終わりのFENDがなくても受信が途切れたら確定');

  // 受信の1秒後に、来た経路で自動返信 (ACKは別に即返す)
  const a = makeGate();
  const ev = []; a.g.on('auto-reply', (r) => ev.push(r));
  a.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:hello{12');
  assert.strictEqual(a.sentIS[0], 'JA1IGT-10>APZIGW,TCPIP*::JA5QQQ   :ack12'); // ACKはすぐ
  assert.strictEqual(a.sentIS.length, 1);
  await sleep(300); assert.strictEqual(a.sentIS.length, 1); // まだ返信していない
  await sleep(900);
  assert.strictEqual(a.sentIS[1], 'JA1IGT-10>APZIGW,TCPIP*::JA5QQQ   :AA:Msg Acked'); // 番号なし
  assert.strictEqual(ev[0].text, 'AA:Msg Acked');
  // 同じメッセージ(同じ番号)の再送には、ACKだけ返し、自動返信は1回だけ
  a.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:hello{12');
  await sleep(1300);
  assert.strictEqual(a.sentIS.filter((x) => x.includes('AA:Msg Acked')).length, 1);
  // 相手が自動返信(AA:)なら返さない
  const b = makeGate();
  b.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:AA:Msg Acked{7');
  await sleep(1300);
  assert.deepStrictEqual(b.sentIS, ['JA1IGT-10>APZIGW,TCPIP*::JA5QQQ   :ack7']);
  // RFで来たらRFで返す / 本文は設定で変えられる / オフなら返さない
  const c = makeGate({ autoReplyText: 'AA:Hi' });
  c.g.onRf({ src: 'JA5QQQ', dest: 'APRS', path: ['WIDE1-1*'], info: ':JA1IGT-10:ping{3' });
  await sleep(1300);
  assert.ok(allTx(c).some((x) => x.includes(':AA:Hi') && !x.includes(':AA:Hi{')), allTx(c).join('|'));
  const d = makeGate({ autoReply: false });
  d.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:hello{9');
  await sleep(1300);
  assert.strictEqual(d.sentIS.length, 1);
  // Kenwood機は情報部の末尾にCRを付ける: 番号を読み取れてACKが返る
  const kw = makeGate();
  kw.g.onRf({ src: 'JA1XXX-7', dest: 'APK003', path: ['WIDE1-1'], info: ':JA1IGT-10:test{8\r' });
  assert.ok(allTx(kw).includes('JA1IGT-10>APZIGW::JA1XXX-7 :ack8'), allTx(kw).join('|'));
  assert.strictEqual(parse({ src: 'A', dest: 'APRS', path: [], info: ':JA1IGT-10:ack94\r' }).ackId, '94');
  // ACKの書き方いろいろ(大文字・replay-ack)はメッセージ扱いにせず、自動返信もしない
  for (const txt of ['ack12', 'ACK12', 'ack12}34', 'ack12}', 'rej5']) {
    const p = parse({ src: 'A', dest: 'APRS', path: [], info: `:JA1IGT-10:${txt}` });
    assert.ok(p.isAck || p.isRej, txt); assert.strictEqual(p.ackId, txt.replace(/^(ack|rej)/i, '').replace(/\}.*/, ''));
  }
  const e = makeGate(); const msgs = []; e.g.on('message', (m) => msgs.push(m));
  e.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:ACK77}12');
  e.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:no id message');
  await sleep(1300);
  assert.strictEqual(msgs.filter((m) => /^ACK/i.test(m.text)).length, 0);
  assert.strictEqual(e.sentIS.length, 0); // ACKにも番号なしにも、返信しない
  // 同じ相手へは60秒に1回まで
  const f = makeGate();
  f.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:one{1');
  f.g.onIs('JA5QQQ>APRS,TCPIP*,qAC,X::JA1IGT-10:two{2');
  await sleep(1400);
  assert.strictEqual(f.sentIS.filter((x) => x.includes('AA:Msg Acked')).length, 1);
  // RFで来たメッセージへのACKは、中継してくれたデジピーターを逆にたどって返す(直接なら経路なし)
  const h = makeGate();
  h.g.onRf({ src: 'JA5QQQ', dest: 'APRS', path: ['JA1DIG*', 'WIDE1*', 'WIDE2-1'], info: ':JA1IGT-10:hi{5' });
  h.g.onRf({ src: 'JA5RRR', dest: 'APRS', path: ['WIDE1-1'], info: ':JA1IGT-10:hi{6' });
  const tx = allTx(h);
  assert.ok(tx.includes('JA1IGT-10>APZIGW,JA1DIG::JA5QQQ   :ack5'), tx.join('|'));
  assert.ok(tx.includes('JA1IGT-10>APZIGW::JA5RRR   :ack6'), tx.join('|'));
  // メッセージのコマンド
  const k = makeGate({ lat: 35.658, lon: 139.70167 });
  k.g.onRf({ src: 'JA5QQQ', dest: 'APRS', path: ['JA1DIG*', 'WIDE1*'], info: ':JA1IGT-10:?APRSP{1' });
  k.g.onRf({ src: 'JA5NEAR', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
  await sleep(1300);
  const ktx = allTx(k);
  assert.ok(ktx.some((x) => x.startsWith('JA1IGT-10>APZIGW,JA1DIG:!3539')), ktx.join('|')); // 位置ビーコン(逆経路)
  assert.ok(!ktx.some((x) => x.includes('AA:Msg Acked')), '自動返信は出さない');
  const k2 = makeGate();
  k2.g.onRf({ src: 'JA5NEAR', dest: 'APRS', path: [], info: '!3539.48N/13942.10E>x' });
  k2.g.onRf({ src: 'JA5QQQ', dest: 'APRS', path: ['JA1DIG*'], info: ':JA1IGT-10:?APRSD{2' });
  k2.g.onRf({ src: 'JA5RRR', dest: 'APRS', path: ['WIDE1-1'], info: ':JA1IGT-10:?PING?{3' });
  k2.g.onRf({ src: 'JA5SSS', dest: 'APRS', path: [], info: ':JA1IGT-10:?APRSS' });
  await sleep(1300);
  const t2 = allTx(k2);
  assert.ok(t2.some((x) => x.includes(':Directs= ') && x.includes('JA5NEAR')), t2.join('|'));
  assert.ok(t2.some((x) => x.includes(':JA5RRR>APRS,WIDE1-1')), t2.join('|'));
  assert.ok(t2.some((x) => /^JA1IGT-10>APZIGW::?[^:]*:>/.test(x) || x.includes(':>')), t2.join('|')); // ステータス
  // クエリ(番号つき)にはACKを返さず、答えだけ返す
  assert.ok(!allTx(k2).some((x) => /:ack[234]$/.test(x)), allTx(k2).join('|'));
  // 番号なし(THD72などの試験送信)でも答える / 直接受信の局がなければ None / 別のコマンドは続けて答える
  const k4 = makeGate();
  k4.g.onRf({ src: 'JA5TTT-7', dest: 'APRS', path: [], info: ':JA1IGT-10:?APRSD' });
  k4.g.onRf({ src: 'JA5TTT-7', dest: 'APRS', path: [], info: ':JA1IGT-10:?PING?' });
  await sleep(1300);
  const k5 = makeGate(); // 直接受信の局がいなければ None (中継されて届いた局しかいない)
  k5.g.onRf({ src: 'JA5UUU', dest: 'APRS', path: ['JA1DIG*'], info: ':JA1IGT-10:?APRSD' });
  await sleep(1300);
  assert.ok(allTx(k5).some((x) => /::JA5UUU   :None$/.test(x)), allTx(k5).join('|'));
  const t4 = allTx(k4);
  assert.ok(t4.some((x) => /::JA5TTT-7 :Directs= JA5TTT-7$/.test(x)), t4.join('|')); // 問い合わせた局自身も、直接受信なら含む
  assert.ok(t4.some((x) => x.includes(':JA5TTT-7>APRS')), t4.join('|'));
  // 同じ相手は60秒に1回 / オフなら答えない
  k2.g.onRf({ src: 'JA5RRR', dest: 'APRS', path: ['WIDE1-1'], info: ':JA1IGT-10:?PING?{4' });
  await sleep(1300);
  assert.strictEqual(allTx(k2).filter((x) => x.includes(':JA5RRR>APRS,WIDE1-1')).length, 1);
  const k3 = makeGate({ msgCommands: false });
  k3.g.onRf({ src: 'JA5QQQ', dest: 'APRS', path: [], info: ':JA1IGT-10:?PING?{1' });
  await sleep(1300);
  assert.ok(!allTx(k3).some((x) => x.includes(':JA5QQQ>APRS')));
  passed++; console.log('  ok  自動返信: 1秒後に同じ経路で返信 / 再送には1回だけ / AA:には返さない / 本文変更 / オフ');
}

t('オブジェクト: パケットの形式 (名前9文字・* / _・時刻・位置) と、送り先', () => {
  const { objectInfo } = require('./aprs');
  const o = { name: 'HILL01', lat: 35.6586, lon: 139.7454, symbolTable: '/', symbolCode: '-', comment: 'test point' };
  const now = new Date(Date.UTC(2026, 10, 28, 9, 5));
  assert.strictEqual(objectInfo(o, true, now), ';HILL01   *280905z3539.52N/13944.72E-test point');
  assert.strictEqual(objectInfo(o, false, now), ';HILL01   _280905z3539.52N/13944.72E-test point');
  assert.strictEqual(objectInfo({ ...o, name: 'ABCDEFGHI' }, true, now).slice(0, 11), ';ABCDEFGHI*');
  const k = makeGate({ beaconIsMin: 30, beaconRfMin: 30 });
  const r = k.g.sendObject(o, true);
  assert.ok(k.sentIS[0].startsWith('JA1IGT-10>APIGTX,TCPIP*:;HILL01   *') || k.sentIS[0].includes(',TCPIP*:;HILL01   *'), k.sentIS[0]);
  assert.strictEqual(r.rf, '送信キューへ');
  const k3 = makeGate({ beaconIsMin: 30, beaconRfMin: 30 });
  k3.g.sendObject(o, true, 'is'); assert.strictEqual(k3.sentIS.length, 1); assert.ok(!k3.g.txq || k3.g.txq.length === 0); // 'is' のときは RF へ送らない
  const k4 = makeGate({ beaconIsMin: 30, beaconRfMin: 30 });
  k4.g.sendObject(o, true, 'rf'); assert.strictEqual(k4.sentIS.length, 0); // 'rf' のときは インターネットへ送らない
  const k2 = makeGate({ beaconIsMin: 0, beaconRfMin: 30, txEnabled: false });
  const r2 = k2.g.sendObject(o, false);
  assert.strictEqual(k2.sentIS.length, 0); assert.ok(/OFF/.test(r2.rf));
});

t('オブジェクト: RFへ出すTNC (発信元はTNC1のコール。TNC2は、TNC2のビーコン設定で出す)', () => {
  const o = { name: 'HILL01', lat: 35.6586, lon: 139.7454, symbolTable: '/', symbolCode: '-', comment: 'test point' };
  const mk = (over = {}) => {
    const cfg = { callsign: 'JA1IGT-10', gateRfToIs: true, gateIsToRf: true, txEnabled: true, rxOnly: false, beaconPath: 'WIDE1-1', gatePath: '', lat: 35.658, lon: 139.70167, beaconIsMin: 30, beaconRfMin: 30,
      station2: { callsign: 'JA1IGT-5', txEnabled: true, beaconPath: 'WIDE2-1', beaconIsMin: 30, beaconRfMin: 20, lat: 35.7, lon: 139.8 }, ...over };
    const sentIS = [], sentRF = [];
    const g = new IGate(() => cfg, { sendIS: (l) => sentIS.push(l), sendRF: (l, role, targets) => sentRF.push({ l, targets }) });
    const all = () => [...sentRF.map((x) => ({ l: x.l, targets: x.targets })), ...g.txq.map((x) => ({ l: x.tnc2, targets: x.targets }))];
    return { g, cfg, sentIS, all };
  };
  let k = mk(); let r = k.g.sendObject({ ...o, rfTo: 2 }, true);
  assert.strictEqual(k.sentIS.length, 1); assert.ok(k.sentIS[0].startsWith('JA1IGT-10>'), k.sentIS[0]); // インターネットへは、TNC1のコールで1回だけ
  assert.strictEqual(k.all().length, 1); assert.deepStrictEqual(k.all()[0].targets, [2]);
  assert.ok(k.all()[0].l.startsWith('JA1IGT-10>') && k.all()[0].l.includes(',WIDE2-1:;HILL01   *'), k.all()[0].l); // 発信元はTNC1のコール、経路はTNC2のもの
  assert.strictEqual(r.rf, 'TNC2: 送信キューへ');
  k = mk(); r = k.g.sendObject({ ...o, rfTo: 3 }, true);
  assert.deepStrictEqual(k.all().map((x) => x.targets).sort(), [[1], [2]]); assert.ok(/TNC1: .*TNC2: /.test(r.rf), r.rf);
  k = mk(); k.g.sendObject(o, true); assert.deepStrictEqual(k.all().map((x) => x.targets), [[1]]); // 未設定 = TNC1だけ (これまでと同じ)
  k = mk(); k.g.sendObject({ ...o, rfTo: 3 }, true, 'rf', 2); assert.strictEqual(k.sentIS.length, 0); assert.deepStrictEqual(k.all().map((x) => x.targets), [[2]]); // TNC2のビーコンの時機は、TNC2だけ
  k = mk(); k.g.sendObject({ ...o, rfTo: 1 }, true, 'rf', 2); assert.strictEqual(k.all().length, 0); // TNC1だけのオブジェクトは、TNC2の時機では送らない
  k = mk(); k.cfg.station2.beaconRfMin = 0; r = k.g.sendObject({ ...o, rfTo: 2 }, true); assert.ok(/間隔が0/.test(r.rf) && k.all().length === 0, r.rf);
  k = mk(); k.cfg.station2 = {}; r = k.g.sendObject({ ...o, rfTo: 2 }, true); assert.ok(/TNC2が未設定/.test(r.rf) && k.all().length === 0, r.rf);
});

t('画面: TNCの送信許可(吐き出し/ビーコン/デジピート)の復元が、コメントに巻き込まれていない', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, 'index.html'), 'utf8');
  for (const id of ['c-tgate', 'c-tbeacon', 'c-tdigi']) {
    const line = html.split('\n').find((l) => l.includes(`$('${id}').checked = t.`));
    assert.ok(line, `${id} を設定する行がありません`);
    assert.ok(!line.slice(0, line.indexOf(`$('${id}').checked = t.`)).includes('//'), `${id} の設定が // コメントの後ろにあり、実行されません`);
  }
});

async function mailTest() {
  const net = require('net'); const { sendMail } = require('./mailer');
  let got = '';
  const srv = net.createServer((s) => {
    s.write('220 hi\r\n'); let data = false;
    s.on('data', (d) => {
      const x = d.toString(); if (data) { got += x; if (x.includes('\r\n.\r\n')) { data = false; s.write('250 ok\r\n'); } return; }
      for (const l of x.split('\r\n').filter(Boolean)) {
        if (/^EHLO/.test(l)) s.write('250-x\r\n250 AUTH PLAIN\r\n'); else if (/^AUTH/.test(l)) { got += 'AUTH\n'; s.write('235 ok\r\n'); }
        else if (/^MAIL|^RCPT/.test(l)) { got += l + '\n'; s.write('250 ok\r\n'); } else if (/^DATA/.test(l)) { data = true; s.write('354 go\r\n'); } else if (/^QUIT/.test(l)) s.end('221 bye\r\n');
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await sendMail({ host: '127.0.0.1', port: srv.address().port, user: 'a@b.jp', pass: 'pw', from: 'iGateX <a@b.jp>', to: 'c@d.jp', subject: '異常: TNC', text: '本文\n.点から始まる行' });
  srv.close();
  assert.ok(got.includes('AUTH') && got.includes('MAIL FROM:<a@b.jp>') && got.includes('RCPT TO:<c@d.jp>'));
  assert.ok(/Subject: =\?UTF-8\?B\?/.test(got));
  const body = got.split('\r\n\r\n')[1].split('\r\n.')[0].replace(/\r\n/g, '');
  assert.strictEqual(Buffer.from(body, 'base64').toString().replace(/\r\n/g, '|'), '本文|.点から始まる行');
  passed++; console.log('  ok  メール送信 (SMTP): 認証・宛先・日本語の件名と本文');
}


async function discordTest() {
  const https = require('https'); const { sendDiscord, validUrl } = require('./discord');
  assert.ok(validUrl('https://discord.com/api/webhooks/123456/abc-DEF_9'));
  assert.ok(!validUrl('http://discord.com/api/webhooks/1/a') && !validUrl('https://evil.example/api/webhooks/1/a') && !validUrl('https://discord.com.evil.jp/api/webhooks/1/a'));
  await assert.rejects(sendDiscord('https://evil.example/x', 'a'), /正しくありません/);
  const orig = https.request; let sent = null;
  https.request = (opt, cb) => { // 本物のDiscordへは送らず、送ろうとした中身だけを確認する
    const { EventEmitter } = require('events'); const req = new EventEmitter();
    req.end = (body) => { sent = { opt, body: JSON.parse(body) }; const res = new EventEmitter(); res.statusCode = 204; cb(res); res.emit('end'); };
    req.destroy = () => {}; return req;
  };
  try { await sendDiscord('https://discord.com/api/webhooks/123456/abc', '異常: TNC\n@everyone'); } finally { https.request = orig; }
  assert.strictEqual(sent.opt.hostname, 'discord.com'); assert.strictEqual(sent.opt.path, '/api/webhooks/123456/abc');
  assert.strictEqual(sent.body.username, 'iGateX'); assert.deepStrictEqual(sent.body.allowed_mentions, { parse: [] });
  assert.ok(sent.body.content.includes('異常: TNC'));
  passed++; console.log('  ok  Discord通知: URLの検査・送信先・名前は iGateX 固定・@everyone は無効');
}


function deviceTest() {
  const { identify } = require('./devices'); const mk = (c) => '`12345678' + c;
  assert.strictEqual(identify('APDW16', '!3541.00N/13945.00E>x'), 'Dire Wolf');
  assert.strictEqual(identify('ABCDEF', mk('>hello&')), 'Kenwood TH-D75');
  assert.strictEqual(identify('ABCDEF', mk('>hello^')), 'Kenwood TH-D74');
  assert.strictEqual(identify('ABCDEF', mk('>hello')), 'Kenwood TH-D7');
  assert.strictEqual(identify('ABCDEF', mk(']hello=')), 'Kenwood TM-D710');
  assert.strictEqual(identify('APNK02', '!3541.00N/13945.00E>x'), 'Kenwood TM-D710'); assert.strictEqual(identify('APNK01', '!3541.00N/13945.00E>x'), 'Kenwood TM-D700');
  assert.strictEqual(identify('ABCDEF', mk('hello_3')), 'Yaesu FT5D');
  assert.strictEqual(identify('APK005', '!3541.00N/13945.00E>x'), 'Kenwood TH-D75'); assert.strictEqual(identify('APY05D', '!x'), 'Yaesu FT5D'); assert.strictEqual(identify('APU25N', '!x'), 'UI-View32'); assert.strictEqual(identify('QQQQQQ', '!x'), '');
  assert.strictEqual(identify('APK005', '!3541.00N/13945.00E>x', [{ tocall: 'APK0??', mice: '', name: 'Kenwood 新機種' }]), 'Kenwood 新機種');
  assert.strictEqual(identify('ABCDEF', mk('>x&'), [{ tocall: '', mice: '&', name: 'カスタム' }]), 'カスタム'); // 先頭か末尾の記号に一致
  const both = [{ tocall: 'APK005', mice: '>&', name: 'セット登録' }]; // 宛先と Mic-E 記号の両方を登録 (どちらかに一致すれば同じ名前)
  assert.strictEqual(identify('APK005', '!3541.00N/13945.00E>x', both), 'セット登録'); assert.strictEqual(identify('ABCDEF', mk('>x>&'), both), 'セット登録'); assert.strictEqual(identify('ZZZZZZ', '!x', both), '');
  passed++; console.log('  ok  機種名の判別: TOCALL・Mic-E・追加した機種');
}
function dprsTest() {
  const { crc16, check, DprsRx } = require('./dprs'); const ax = require('./ax25');
  const body = 'AE5PL-T>API282,DSTAR*:!3302.39N/09644.66W>/';
  assert.strictEqual(crc16(Buffer.from(body + '\r', 'latin1')), 'CE3E'); // 仕様書の例
  assert.strictEqual(check('$$CRCCE3E,' + body).kind, 'ok'); assert.strictEqual(check('$$CRCce3e,' + body).kind, 'ok');
  assert.strictEqual(check('$$CRC0000,' + body).kind, 'crc'); assert.strictEqual(check('hello').kind, 'bad');
  const got = []; const rx = new DprsRx((t) => { const f = ax.parseTNC2(t); got.push(f && f.src + '>' + f.dest); return !!f; });
  rx.push(Buffer.from('$GPGGA,1\r\n$$CRCCE3E,' + body.slice(0, 20))); rx.push(Buffer.from(body.slice(20) + '\r\n$$CRC0000,' + body + '\r')); // 途中で区切れても、NMEA が混ざっても、よい
  assert.deepStrictEqual(got, ['AE5PL-T>API282']); assert.strictEqual(rx.stats.ok, 1); assert.strictEqual(rx.stats.crcBad, 1);
  { const d = require('./dprs'); const out = []; const g = new d.DprsRx((t) => { out.push(t); return !!ax.parseTNC2(t); });
    const nm = (x) => x + '*' + d.xor(x.slice(1));
    const feed = (c8, m) => { g.push(Buffer.from(nm('$GPRMC,052300,A,3539.50,N,13942.70,E,12.0,090.0,291126,,,A') + '\r\n' + nm('$GPGGA,052300,3539.50,N,13942.70,E,1,08,1,10,M,,M,,') + '\r\n')); const b = c8 + ',' + m; g.push(Buffer.from(b + '*' + d.xor(b) + '\r\n')); };
    feed('JA1XXX A', 'LK  PETE IN TEXAS'); feed('JA1XXX  ', 'BB '); feed('JA1XXX A', 'LK  X');
    g.push(Buffer.from('JA1XXX A,LK  X*00\r\n'));
    assert.strictEqual(out[0], 'JA1XXX-A>APDPRS,DSTAR*:!3539.50N/13942.70Ek090/012PETE IN TEXAS');
    assert.strictEqual(out[1], 'JA1XXX>APDPRS,DSTAR*:!3539.50N/13942.70E!090/012');
    // 実機 (メッセージが空で、時刻・品質も空欄): 「呼出符号8文字,」だけの行
    { const o2 = []; const g2 = new d.DprsRx((t) => { o2.push(t); return !!ax.parseTNC2(t); });
      g2.push(Buffer.from(nm('$GPGGA,,3539.50,N,13942.70,E,,,62,M,,,,,') + '\r\n' + nm('$GPRMC,,A,3539.50,N,13942.70,E,,,,,') + '\r\nJA1XXX A,\r\n'));
      assert.deepStrictEqual(o2, ['JA1XXX-A>APDPRS,DSTAR*:!3539.50N/13942.70E[']); }
    assert.strictEqual(out.length, 3); assert.strictEqual(g.stats.gps, 3); assert.strictEqual(g.stats.bad, 1); // チェックサム不一致は捨てる
    assert.deepStrictEqual(d.symbolFromXyz('OG#'), ['\\', '&']); assert.deepStrictEqual(d.symbolFromXyz('SA9'), ['9', 'a']); assert.strictEqual(d.dstarCall('JA1ABCDA'), 'JA1ABCDA');
    passed++; console.log('  ok  D-PRS: GPSモード($GPRMC/$GPGGA+メッセージ)をAPRSに変換'); }
  passed++; console.log('  ok  D-PRS: CRC検査・行の取り出し・不一致は捨てる');
}
integration().then(() => { agwUnitTest(); dualGateTest(); return splitGateTest(); }).then(statusAgwTest).then(multiPortTest).then(failoverTest).then(dualTest).then(autoReplyTest).then(deviceTest).then(dprsTest).then(mailTest).then(discordTest).then(bundleTest).then(() => { console.log(`\n${passed} tests passed`); process.exit(0); }, (e) => { console.error('FAIL', e); process.exit(1); });
