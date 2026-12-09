'use strict';
// D-PRS (D-STAR の GPS-A モード) の受信。無線機のデータポートから流れてくる
//   $$CRC<4桁の16進>,<APRSの文字列><CR>
// の行を取り出し、CRC を検査して、通常の APRS (TNC2形式) の文字列にします。
// CRC は CRC-16-CCITT (AX.25 の FCS と同じ。初期値 0xFFFF・LSBファースト・最後にビット反転)。
// 計算の対象は、カンマの直後から、行末の CR まで ($$CRCxxxx, 自体は含みません)。

function crc16(buf) {
  let crc = 0xffff;
  for (const x0 of buf) {
    let x = x0;
    for (let i = 0; i < 8; i++) {
      const f = (crc & 1) !== (x & 1);
      crc >>= 1;
      if (f) crc ^= 0x8408;
      x >>= 1;
    }
  }
  return ((crc ^ 0xffff) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

// 1行を調べる。{ kind: 'ok'|'crc'|'bad', tnc2, calc }
function check(s) {
  const m = /^\$\$CRC([0-9A-Fa-f]{4}),([\s\S]*)$/.exec(String(s));
  if (!m) return { kind: 'bad' };
  const body = m[2];
  const calc = crc16(Buffer.from(body + '\r', 'latin1'));
  return { kind: calc === m[1].toUpperCase() ? 'ok' : 'crc', tnc2: body, calc };
}

// ---- GPS モード ($GPRMC / $GPGGA と、メッセージ行) → APRS 位置 ----
// 無線機の GPS モードは、$GPRMC / $GPGGA の行のあとに「呼出符号8文字,メッセージ*XOR」の行を出す。
const NMEA_RE = /^\$GP(RMC|GGA),[-.,0-9A-Z]*\*([0-9A-F]{2})$/;
const MSG_RE = /^([ 0-9A-Z]{8}),([ABDHJLMNOPQS][0-9A-Z][ 0-9A-Z])\x20?([\x20-\x7e]{0,13})\*([0-9A-F]{2})\s*$/;
function xor(str) { let x = 0; for (const c of Buffer.from(str, 'latin1')) x ^= c; return x.toString(16).toUpperCase().padStart(2, '0'); }
function nmeaOk(line) { const i = line.indexOf('*'); return i > 0 && xor(line.slice(1, i)) === line.slice(i + 1, i + 3).toUpperCase(); }
function nmeaPos(line) {
  const f = line.slice(0, line.indexOf('*')).split(',');
  let la, ns, lo, ew;
  if (f[0] === '$GPRMC') { if (f[2] !== 'A') return null; la = f[3]; ns = f[4]; lo = f[5]; ew = f[6]; }
  else { if (f[6] === '0') return null; la = f[2]; ns = f[3]; lo = f[4]; ew = f[5]; }
  const m1 = /^(\d{2})(\d{2}\.\d+)$/.exec(la || ''), m2 = /^(\d{3})(\d{2}\.\d+)$/.exec(lo || '');
  if (!m1 || !m2 || !/^[NS]$/.test(ns) || !/^[EW]$/.test(ew)) return null;
  const out = { latD: +m1[1], latM: +m1[2], ns, lonD: +m2[1], lonM: +m2[2], ew };
  if (f[0] === '$GPRMC') { out.speed = +f[7] || 0; out.course = +f[8] || 0; }
  return out;
}
// 「呼出符号8文字」→ TNC2 の局名。8文字目が ID。
function dstarCall(c8) {
  const call = c8.slice(0, 7).trim(), id = c8[7];
  if (!/^[0-9A-Z]{3,7}$/.test(call) || !/[A-Z]/.test(call)) return '';
  if (id === ' ') return call;
  if (call.length === 7) return call + id;
  return call + '-' + id;
}
// GPSxyz → [表, 記号]。表は '/'・'\\'・オーバーレイ文字。見つからなければ null。
function symbolFromXyz(xyz) {
  const x = xyz[0], y = xyz[1], z = xyz[2];
  const prim = { B: [0x21, 'B', 15], M: [0x3a, 'R', 7], H: [0x5b, 'S', 6], L: [0x61, 'A', 26], J: [0x7b, '1', 4] };
  const sec = { O: 'B', N: 'R', D: 'S', S: 'A', Q: '1' }; // 副表の頭文字 → 対応する主表の頭文字
  const secBase = { O: 'B', N: 'M', D: 'H', S: 'L', Q: 'J' };
  let tbl, key;
  if (prim[x]) { tbl = '/'; key = x; } else if (secBase[x]) { tbl = '\\'; key = secBase[x]; }
  else if (x === 'P' || x === 'A') { // 数字と英大文字そのもの
    if (!/[0-9A-Z]/.test(y)) return null;
    tbl = x === 'P' ? '/' : '\\'; if (tbl === '\\' && /[0-9A-Z]/.test(z)) tbl = z; return [tbl, y];
  } else return null;
  const [base, first, n] = prim[key];
  const idx = key === 'J' ? y.charCodeAt(0) - 0x31 : y.charCodeAt(0) - first.charCodeAt(0);
  if (!(idx >= 0 && idx < n)) return null;
  if (tbl === '\\' && /[0-9A-Z]/.test(z)) tbl = z;
  return [tbl, String.fromCharCode(base + idx)];
}
function fmtLat(d, m, ns) { const t = (m).toFixed(2).padStart(5, '0'); return String(d).padStart(2, '0') + t + ns; }
function fmtLon(d, m, ew) { const t = (m).toFixed(2).padStart(5, '0'); return String(d).padStart(3, '0') + t + ew; }
// 位置 + メッセージ → TNC2 (宛先は APDPRS、経路は DSTAR*)
function gpsToTnc2(pos, c8, tail) {
  const src = dstarCall(c8); if (!src) return null;
  const sym = symbolFromXyz(tail.slice(0, 3)); let text = '';
  let tbl = '/', code = '[';
  const ok = sym && (tail[3] === ' ' || tail.length <= 3);
  if (ok) { tbl = sym[0]; code = sym[1]; text = tail.slice(4); } else text = tail;
  text = text.replace(/[^\x20-\x7e]/g, '').trim();
  let ext = '';
  if (pos.speed !== undefined && (pos.speed > 0 || pos.course > 0)) ext = String(Math.round(pos.course) % 360 || 360).padStart(3, '0') + '/' + String(Math.round(pos.speed)).padStart(3, '0');
  return `${src}>APDPRS,DSTAR*:!${fmtLat(pos.latD, pos.latM, pos.ns)}${tbl}${fmtLon(pos.lonD, pos.lonM, pos.ew)}${code}${ext}${text}`;
}

// 無線機から流れてきたバイト列を受け取り、行ごとに区切って処理する。$$CRC を含まない行 (NMEA など) は読み飛ばす。
class DprsRx {
  constructor(onTnc2) {
    this.onTnc2 = onTnc2; this.buf = '';
    this.pos = null; this.posAt = 0;
    this.stats = { bytes: 0, lines: 0, ok: 0, crcBad: 0, bad: 0, gps: 0, last: '', lastBad: '' };
  }
  push(b) {
    this.stats.bytes += b.length;
    this.buf += Buffer.from(b).toString('latin1');
    if (this.buf.length > 4096) this.buf = this.buf.slice(-1024);
    let m;
    while ((m = /[\r\n]/.exec(this.buf))) {
      const line = this.buf.slice(0, m.index); this.buf = this.buf.slice(m.index + 1);
      if (line) this._line(line);
    }
  }
  _gps(line) {
    if (/^\$GP(RMC|GGA),/.test(line)) { if (nmeaOk(line)) { const p = nmeaPos(line); if (p) { const keep = this.pos && Date.now() - this.posAt < 3000 ? this.pos : null; if (p.speed === undefined && keep && keep.speed !== undefined) { p.speed = keep.speed; p.course = keep.course; } this.pos = p; this.posAt = Date.now(); } } return; }
    // メッセージが空の無線機は、「呼出符号8文字,」だけの行 (記号もチェックサムも無し) を出す
    const e = /^([ 0-9A-Z]{8}),\s*$/.exec(line);
    const m = e ? null : MSG_RE.exec(line); if (!m && !e) return;
    const body = e ? line.trim() : line.slice(0, line.lastIndexOf('*')), msg = body.slice(9);
    if (m) { const cs = m[4]; if (xor(body) !== cs && xor(msg) !== cs) { this.stats.bad++; this.stats.lastBad = line.slice(0, 120) + ' (メッセージのチェックサム不一致)'; return; } }
    if (!this.pos || Date.now() - this.posAt > 10000) return; // 位置が無い・古い
    const pos = this.pos; this.pos = null;
    const t = gpsToTnc2(pos, e ? e[1] : m[1], body.slice(9)); if (!t) { this.stats.bad++; this.stats.lastBad = line.slice(0, 120) + ' (呼出符号を変換できない)'; return; }
    let used = false; try { used = this.onTnc2(t) !== false; } catch { used = false; }
    if (used) { this.stats.ok++; this.stats.gps++; this.stats.last = t.slice(0, 120); } else { this.stats.bad++; this.stats.lastBad = line.slice(0, 120); }
  }
  _line(line) {
    const i = line.indexOf('$$CRC'); if (i < 0) return this._gps(line.trim());
    this.stats.lines++;
    const r = check(line.slice(i));
    if (r.kind === 'ok') {
      let used = false; try { used = this.onTnc2(r.tnc2) !== false; } catch { used = false; }
      if (used) { this.stats.ok++; this.stats.last = r.tnc2.slice(0, 120); } else { this.stats.bad++; this.stats.lastBad = line.slice(0, 120); }
    } else if (r.kind === 'crc') { this.stats.crcBad++; this.stats.lastBad = `${line.slice(0, 100)} (CRC計算値 ${r.calc})`; }
    else { this.stats.bad++; this.stats.lastBad = line.slice(0, 120); }
  }
}
module.exports = { crc16, check, DprsRx, symbolFromXyz, dstarCall, gpsToTnc2, xor };
