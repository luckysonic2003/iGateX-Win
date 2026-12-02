'use strict';
// APRS 情報部のパース（位置 / 圧縮 / Mic-E / メッセージ / オブジェクト / ステータス）と補助関数

function passcode(call) {
  call = call.split('-')[0].toUpperCase();
  let h = 0x73e2;
  for (let i = 0; i < call.length; i += 2) {
    h ^= call.charCodeAt(i) << 8;
    if (i + 1 < call.length) h ^= call.charCodeAt(i + 1);
  }
  return h & 0x7fff;
}

function fmtCoord(v, degDigits, pos, neg) {
  const h = v >= 0 ? pos : neg;
  v = Math.abs(v);
  let d = Math.floor(v);
  let m = Math.round((v - d) * 6000) / 100;
  if (m >= 60) { d += 1; m = 0; }
  return String(d).padStart(degDigits, '0') + m.toFixed(2).padStart(5, '0') + h;
}

function formatPosition(lat, lon, table, code) {
  return fmtCoord(lat, 2, 'N', 'S') + table + fmtCoord(lon, 3, 'E', 'W') + code;
}

// オブジェクト: ;名前(9文字) * または _ ・時刻(日時分+z)・位置・コメント。 * = 表示中(ライブ)、_ = 取り消し(キル)
function objectInfo(o, live, now = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0');
  const ts = p2(now.getUTCDate()) + p2(now.getUTCHours()) + p2(now.getUTCMinutes()) + 'z';
  return ';' + String(o.name).padEnd(9, ' ').slice(0, 9) + (live ? '*' : '_') + ts + formatPosition(o.lat, o.lon, o.symbolTable || '/', o.symbolCode || '/') + String(o.comment || '').slice(0, 43);
}

function base91(s) {
  let v = 0;
  for (const ch of s) v = v * 91 + (ch.charCodeAt(0) - 33);
  return v;
}

function posBody(s) {
  if (!s) return null;
  const c = s[0];
  if (/[0-9 ]/.test(c)) {
    const m = /^(\d{2})([\d ]{2}\.[\d ]{2})([NS])(.)(\d{3})([\d ]{2}\.[\d ]{2})([EW])(.)([\s\S]*)$/.exec(s);
    if (!m) return null;
    let lat = parseInt(m[1], 10) + parseFloat(m[2].replace(/ /g, '0')) / 60;
    let lon = parseInt(m[5], 10) + parseFloat(m[6].replace(/ /g, '0')) / 60;
    if (m[3] === 'S') lat = -lat;
    if (m[7] === 'W') lon = -lon;
    const ext = /^(\d{3})\/(\d{3})/.exec(m[9]); // データ拡張: 進行方向/速度(ノット)
    return { lat, lon, table: m[4], code: m[8], comment: m[9], ...(/ /.test(m[2] + m[6]) ? { ambiguous: true } : {}), ...(ext ? { course: +ext[1], speed: +ext[2] } : {}) };
  }
  if (s.length >= 13) {
    const lat = 90 - base91(s.slice(1, 5)) / 380926;
    const lon = -180 + base91(s.slice(5, 9)) / 190463;
    const out = { lat, lon, table: s[0], code: s[9], comment: s.slice(13), compressed: true };
    const cc = s.charCodeAt(10) - 33, ss = s.charCodeAt(11) - 33, tt = s.charCodeAt(12) - 33;
    if (cc >= 0 && cc <= 89 && ((tt >> 3) & 3) !== 2) { out.course = cc * 4; out.speed = Math.round(Math.pow(1.08, ss) - 1); } // 高度ではなく進行方向/速度のとき
    return out;
  }
  return null;
}

// Mic-E の宛先先頭3文字に符号化されたメッセージ種別 (APRS101 Ch.10)。P-Z=標準ビット1, A-K=カスタムビット1, 0-9/L=ビット0
const MICE_MSGS = ['Emergency', 'Priority', 'Special', 'Committed', 'Returning', 'In Service', 'En Route', 'Off Duty']; // 添字 = ビット(A,B,C)の値 0..7
function miceMessage(d) {
  let v = 0, std = 0, custom = 0;
  for (let i = 0; i < 3; i++) {
    const c = d[i]; let bit = 0;
    if (c >= 'P' && c <= 'Z') { bit = 1; std++; } else if (c >= 'A' && c <= 'K') { bit = 1; custom++; }
    v = v * 2 + bit;
  }
  if (std && custom) return null; // 標準とカスタムの混在は不正
  if (custom) return `Custom ${7 - v}`;
  return MICE_MSGS[v];
}

function micE(dest, info) {
  const d = dest.split('-')[0].toUpperCase();
  if (d.length < 6 || info.length < 9) return null;
  const digit = (c) => {
    if (c >= '0' && c <= '9') return +c;
    if (c >= 'A' && c <= 'J') return c.charCodeAt(0) - 65;
    if (c >= 'P' && c <= 'Y') return c.charCodeAt(0) - 80;
    if (c === 'K' || c === 'L' || c === 'Z') return 0;
    return NaN;
  };
  const dg = [...d.slice(0, 6)].map(digit);
  if (dg.some(Number.isNaN)) return null;
  const isHigh = (c) => c >= 'P' && c <= 'Z';
  const north = isHigh(d[3]), lonOff = isHigh(d[4]), west = isHigh(d[5]);
  const lat = dg[0] * 10 + dg[1] + (dg[2] * 10 + dg[3] + (dg[4] * 10 + dg[5]) / 100) / 60;
  let dd = info.charCodeAt(1) - 28;
  if (lonOff) dd += 100;
  if (dd >= 190) dd -= 190; else if (dd >= 180) dd -= 80;
  let mm = info.charCodeAt(2) - 28;
  if (mm >= 60) mm -= 60;
  const hh = info.charCodeAt(3) - 28;
  let lon = dd + (mm + hh / 100) / 60;
  if (west) lon = -lon;
  const sp = info.charCodeAt(4) - 28, dc = info.charCodeAt(5) - 28, se = info.charCodeAt(6) - 28;
  let speed = sp * 10 + Math.floor(dc / 10);
  let course = (dc % 10) * 100 + se;
  if (speed >= 800) speed -= 800;
  if (course >= 400) course -= 400;
  return {
    lat: north ? lat : -lat, lon, speed, course,
    code: info[7], table: info[8], comment: info.slice(9), micE: true, miceMessage: miceMessage(d),
  };
}

function message(info) {
  // :ADDRESSEE:text{id
  if (info.length < 11 || info[10] !== ':') return null;
  const to = info.slice(1, 10).trim().toUpperCase();
  // Kenwood(TH-D72/D74/D75など)は、情報部の最後に CR(改行) を付けて送ってくる。これが残るとメッセージ番号を読み取れず、ACKが返らない
  let text = info.slice(11).replace(/[\r\n]+$/, '');
  let id = null;
  const b = text.lastIndexOf('{');
  if (b >= 0 && /^[A-Za-z0-9]{1,5}$/.test(text.slice(b + 1))) {
    id = text.slice(b + 1);
    text = text.slice(0, b);
  }
  // ACK/REJ: 大文字小文字・前後の空白・replay-ack形式(ack12}34 や ack12})も受け付ける
  const ack = /^\s*ack\s*([A-Za-z0-9]{1,5})(?:\}[A-Za-z0-9]{0,5})?\s*$/i.exec(text);
  const rej = /^\s*rej\s*([A-Za-z0-9]{1,5})(?:\}[A-Za-z0-9]{0,5})?\s*$/i.exec(text);
  return { type: 'message', to, text, id, isAck: !!ack, isRej: !!rej, ackId: ack ? ack[1] : rej ? rej[1] : null };
}

function parse(frame) {
  const info = frame.info || '';
  if (!info) return { type: 'empty' };
  switch (info[0]) {
    case '!': case '=': {
      const p = posBody(info.slice(1));
      return p ? { type: 'position', ...p } : { type: 'unknown' };
    }
    case '/': case '@': {
      const p = posBody(info.slice(8));
      return p ? { type: 'position', ...p } : { type: 'unknown' };
    }
    case '`': case "'": {
      const p = micE(frame.dest, info);
      return p ? { type: 'position', ...p } : { type: 'unknown' };
    }
    case ':': return message(info) || { type: 'unknown' };
    case ';': {
      if (info.length < 19) return { type: 'unknown' };
      const p = posBody(info.slice(18));
      return p
        ? { type: 'position', object: info.slice(1, 10).trim(), alive: info[10] === '*', ...p }
        : { type: 'unknown' };
    }
    case ')': {
      const i = info.indexOf('!') >= 0 ? info.indexOf('!') : info.indexOf('_');
      if (i < 0) return { type: 'unknown' };
      const p = posBody(info.slice(i + 1));
      return p ? { type: 'position', object: info.slice(1, i).trim(), alive: info[i] === '!', ...p } : { type: 'unknown' };
    }
    case '>': return { type: 'status', text: info.slice(1) };
    case '_': return { type: 'weather' };
    case 'T': return { type: 'telemetry' };
    case '}': return { type: 'third-party' };
    case '?': return { type: 'query' };
    default: return { type: 'unknown' };
  }
}

// シンボルの一覧・判定は symbols.js
const { SYMBOL_TABLE, symbolMatch } = require('./symbols');

// ---- PHG (出力・アンテナ高・利得・指向) ----
const PHG_DIRS = ['無指向', '北東(NE)', '東(E)', '南東(SE)', '南(S)', '南西(SW)', '西(W)', '北西(NW)', '北(N)'];
function phgDigits(powerW, heightM, gainDbi, dir, rate) {
  const p = Math.max(0, Math.min(9, Math.round(Math.sqrt(Math.max(0, +powerW || 0)))));
  const ft = Math.max(1, (+heightM || 0) / 0.3048);
  const h = Math.max(0, Math.min(9, Math.round(Math.log2(ft / 10))));
  const g = Math.max(0, Math.min(9, Math.round(+gainDbi || 0)));
  const d = Math.max(0, Math.min(8, Math.floor(+dir || 0)));
  const r = Math.max(0, Math.min(9, Math.floor(+rate || 0))); // 5桁目: 1時間あたりの送信回数の目安 (1〜9)。0 = 付けない(4桁)
  return { p, h, g, d, r, code: `${p}${h}${g}${d}${r ? r : ''}`, watts: p * p, heightFt: 10 * 2 ** h, heightM: 10 * 2 ** h * 0.3048, gain: g };
}
// APRS仕様の目安式: 範囲(マイル) = sqrt(2 * 高さ(ft) * sqrt((W/10) * (利得比/2)))
function phgRangeKm(powerW, heightM, gainDbi, dir) {
  const x = phgDigits(powerW, heightM, gainDbi, dir);
  const mi = Math.sqrt(2 * x.heightFt * Math.sqrt((x.watts / 10) * (10 ** (x.gain / 10) / 2)));
  return mi * 1.609344;
}
module.exports = {
  objectInfo, parse, passcode, formatPosition, fmtCoord, MICE_MSGS, SYMBOL_TABLE, symbolMatch, PHG_DIRS, phgDigits, phgRangeKm };
