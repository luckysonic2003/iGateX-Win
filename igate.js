'use strict';
const { identify } = require('./devices');
// IGate の中核ロジック（I/O は注入。RF→IS / IS→RF / メッセージ / ビーコン）
const { EventEmitter } = require('events');
const ax25 = require('./ax25');
const { parse, formatPosition, symbolMatch, phgDigits, objectInfo } = require('./aprs');

const TOCALL = 'APZIGW'; // 実験用 tocall
const RF_TO_IS_BLOCK = new Set(['TCPIP', 'TCPXX', 'NOGATE', 'RFONLY']);
const IS_TO_RF_BLOCK = new Set(['TCPXX', 'NOGATE', 'RFONLY']);
const HEARD_TTL = 30 * 60 * 1000;
const maskList = (m) => { const o = []; if (m & 1) o.push(1); if (m & 2) o.push(2); return o; }; // 聞こえたTNCの番号の一覧
const heardTtl = (cfg) => (Number(cfg && cfg.localMin) > 0 ? Number(cfg.localMin) * 60000 : HEARD_TTL);
function distKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const x = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(x));
}
function bearingDeg(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180, dl = (lon2 - lon1) * rad;
  const y = Math.sin(dl) * Math.cos(lat2 * rad);
  const x = Math.cos(lat1 * rad) * Math.sin(lat2 * rad) - Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos(dl);
  return Math.round((Math.atan2(y, x) / rad + 360) % 360);
}
// 除外局の照合: JA1ABC=全SSID / JA1ABC-9=そのSSIDのみ / JA3*=前方一致
function excludedBy(list, call) {
  call = String(call || '').toUpperCase();
  const base = call.split('-')[0];
  return (list || []).some((p) => {
    p = String(p).toUpperCase().trim();
    if (!p) return false;
    if (p.endsWith('*')) return call.startsWith(p.slice(0, -1));
    return p.includes('-') ? call === p : base === p;
  });
}
const dm = (v, w) => { const a = Math.abs(v), d = Math.floor(a); const m = (a - d) * 60; const mm = Math.floor(m); const cc = Math.round((m - mm) * 100); return `${String(d).padStart(w, '0')}.${String(mm).padStart(2, '0')}.${String(Math.min(cc, 99)).padStart(2, '0')}`; };
const DEDUP_TTL = 30 * 1000;
const TX_SPACING = 4000;
const TX_SPACING_SLOW = 10000; // 書き込みが詰まったあとの、吐き出しの間隔
const SLOW_HOLD = 10 * 60 * 1000; // 詰まってから、間隔を長くしておく時間
const GATE_MAX_WAIT = 60000; // 吐き出しがこれ以上待たされたら捨てる(ms)
const AUTO_REPLY_DELAY = 1000; // 自動返信は、受信の1秒後
const DIGI_SPACING = 1000; // デジピートの次の送信までの間
const DIGI_MAX_WAIT = 10000; // デジピートがこれ以上待たされたら捨てる(ms)
const MAX_HOPS = 0; // ローカル局とみなす、デジピーターの最大段数の既定（0 = 直接聞こえた局だけ）
const CAPS_MIN_DELAY = 5000, CAPS_RAND_DELAY = 60000; // ?IGATE? への返答: 聞いてから5〜65秒後(衝突を避けるため、ばらつかせる)
const CAPS_AFTER_POSIT = 15000; // 位置を送ってから、能力フレームを送るまで
const CAPS_QUERY_GAP = 60000; // ?IGATE? に続けて答えない間隔
const NOGATE_DEFAULT = 'NOGATE,RFONLY';
const RF_TO_IS_FIXED = new Set(['TCPIP', 'TCPXX']); // 仕様で固定の、ISへ出さない経路
const MAX_TXQ = 20;
const MSG_RETRY = [30, 60, 120, 240]; // 再送の間隔(秒)。最後の送信から240秒待っても応答がなければ諦める

const norm = (p) => p.replace(/\*$/, '').toUpperCase();
const RATE_DEFAULT = { min1: 6, min2: 10, min3: 15 }; // 吐き出し局数の上限(1/2/3分間)
const RATE_PAUSE_MS = 3 * 60000; // 3分間の上限に達したら休止する時間

const reCache = new Map();
function patRe(p) { // コールサインのワイルドカード (* ?) → 正規表現
  let r = reCache.get(p);
  if (!r) {
    r = new RegExp('^' + p.trim().toUpperCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    reCache.set(p, r);
  }
  return r;
}
const ST2_KEYS = ['callsign','passcode','isHost','isPort','isServers','filter','lat','lon','symbolTable','symbolCode','comment','beaconPath','beaconIsMin','beaconRfMin','isAutoConnect','gateRfToIs','gateIsToRf','txEnabled','rxOnly','gatePath','digipeat','digiMode','excludeCalls','uiFlood','uiTrace','uiLimit','localMin','phg','dxIs','dxRf','dxReset','dxUnit']; // TNC2が、TNC1とは別に持つ設定の項目
class IGate extends EventEmitter {
  /**
   * @param {() => object} getCfg 現在の設定を返す関数
   * @param {{sendIS:(line:string)=>void, sendRF:(tnc2:string)=>void}} io
   */
  constructor(getCfg, io) {
    super();
    this._base = getCfg; this.ctxN = 0; // ctxN: いま処理しているパケットを聞いたTNC (コール分けのとき、TNC2のパケットはTNC2用の自局情報で処理する)
    this.cfg = () => (this.ctxN === 2 ? this.cfgFor(2) : this._base());
    this.io = io;
    this.heard = new Map();
    this.dedup = new Map();
    this.msgSeen = new Map();
    this.digiSeen = new Map();
    this.ruleSeen = new Map();
    this.st = [null, { msgLog: [], msgGated: 0, capsAt: 0, ruleLog: [], pausedUntil: 0, uiTimes: [], dx: null, dxPending: false, dxLastSent: 0, dxResetKey: '' }, { msgLog: [], msgGated: 0, capsAt: 0, ruleLog: [], pausedUntil: 0, uiTimes: [], dx: null, dxPending: false, dxLastSent: 0, dxResetKey: '' }]; // TNC1用 / TNC2用(コール分け)の、吐き出し局の履歴(ruleLog: { t, call })・休止・UI中継の履歴
    this.txq = [];
    this.autoSeen = new Map(); this.autoHist = new Map();
    this.txTimer = null;
    this.msgId = 0; // 起動するたびに 1 から振る
    this.pending = new Map(); 
    this.stats = { rfRx: 0, rfToIs: 0, isRx: 0, isToRf: 0, dropped: 0, txFrames: 0, digipeated: 0, digiExpired: 0, ruleGated: 0, beaconRf: 0, dprsRx: 0, dprsToIs: 0 };
  }

  _seen(map, key, ttl = DEDUP_TTL) {
    const now = Date.now();
    const t = map.get(key);
    if (t && now - t < ttl) return true;
    map.set(key, now);
    if (map.size > 3000) for (const [k, v] of map) if (now - v >= ttl) map.delete(k);
    return false;
  }

  heardCalls() {
    const now = Date.now();
    const out = [];
    for (const [call, h] of this.heard) {
      if (now - h.t > heardTtl(this.cfg())) this.heard.delete(call);
      else out.push({ call, ...h });
    }
    return out;
  }

  // ---------- RF 受信 ----------
  // ---------- 最長距離 (DX) ----------
  // RFで直接受信した局（デジピート経由・オブジェクト・位置あいまいを除く）のうち、自局から最も遠い局を記録する
  _trackDx(frame, parsed, cfg, now) {
    if (!(cfg.dxIs || cfg.dxRf) || !(cfg.lat || cfg.lon)) return;
    if (parsed.type !== 'position' || parsed.object || parsed.ambiguous || !Number.isFinite(parsed.lat)) return;
    if (frame.path.some((p) => p.endsWith('*'))) return; // デジピート経由は除く
    if (frame.src.toUpperCase() === String(cfg.callsign || '').toUpperCase()) return;
    const km = distKm(cfg.lat, cfg.lon, parsed.lat, parsed.lon);
    if (!this.dx || km > this.dx.km) {
      this.dx = { call: frame.src, lat: parsed.lat, lon: parsed.lon, km, deg: bearingDeg(cfg.lat, cfg.lon, parsed.lat, parsed.lon), t: now };
      this.dxPending = true;
    }
  }
  dxText(cfg = this.cfg()) {
    const d = this.dx; if (!d) return '';
    const mi = cfg.dxUnit === 'mi', dist = mi ? d.km * 0.621371 : d.km;
    const t = new Date(d.t), hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    return `DX: ${d.call} ${dm(d.lat, 2)}${d.lat >= 0 ? 'N' : 'S'} ${dm(d.lon, 3)}${d.lon >= 0 ? 'E' : 'W'} ${dist.toFixed(1)} ${mi ? 'mi' : 'km'} ${hhmm}`;
  }
  // 30秒ごとに呼ぶ: リセット時刻の処理と、更新があれば最短10分間隔でステータス送信
  dxTick(now = Date.now()) { // TNC1用・TNC2用を、それぞれ別に処理する
    let r = false;
    for (const n of [1, 2]) { if (n === 2 && !this.splitOn()) continue; const sv = this.ctxN; this.ctxN = n; try { if (this._dxTick(now)) r = true; } finally { this.ctxN = sv; } }
    return r;
  }
  dxTextN(n) { if (n === 2 && !this.splitOn()) return ''; const sv = this.ctxN; this.ctxN = n === 2 ? 2 : 1; try { return this.dxText(); } finally { this.ctxN = sv; } }
  _dxTick(now) {
    const cfg = this.cfg(), t = new Date(now);
    const key = cfg.dxReset === 'day' ? `${t.getFullYear()}${t.getMonth()}${t.getDate()}` : cfg.dxReset === 'never' ? 'never' : `${t.getFullYear()}${t.getMonth()}${t.getDate()}${t.getHours()}`;
    if (this.dxResetKey && key !== this.dxResetKey) { this.dx = null; this.dxPending = false; }
    this.dxResetKey = key;
    if (!this.dx || !this.dxPending || now - this.dxLastSent < 600000 || !cfg.callsign) return false;
    const text = this.dxText(cfg);
    if (cfg.dxIs) this._sendIS(`${cfg.callsign}>${TOCALL},TCPIP*:>${text}`);
    if (cfg.dxRf && cfg.txEnabled) {
      try { this.queueRf(`${cfg.callsign}>${[TOCALL, ...IGate.parsePath(cfg.beaconPath)].join(',')}:>${text}`, { targets: [this.ctxN === 2 ? 2 : 1], fixed: true }); } catch (e) { this.emit('error-log', `DXステータスをRFへ送れません: ${e.message}`); }
    }
    this.dxPending = false; this.dxLastSent = now;
    return true;
  }
  // D-PRS (D-STAR の GPS-A) で受信した局。受信のみ: APRS-IS へ送り、Heard・Packets に出す (デジピートや自動返信はしない)
  onDprs(frame) {
    const cfg = this.cfg();
    if (excludedBy(cfg.excludeCalls, frame.src)) return;
    const now = Date.now();
    this.stats.dprsRx++;
    const dev = identify(frame.dest, frame.info, cfg.deviceCustom) || 'D-STAR';
    this.heard.set(frame.src, { t: now, hops: 0, dev, via: '' });
    let parsed;
    try { parsed = parse(frame); } catch { parsed = { type: 'unknown' }; }
    const show = (gate) => { this._trackDx(frame, parsed, cfg, now); this.emit('packet', { dir: 'rf', t: now, raw: ax25.toTNC2(frame), frame, parsed, gate, dprs: true }); };
    // D-PRS の決まり: 経路が DSTAR* だけのものだけを、APRS-IS へ送る
    if (!(frame.path.length === 1 && String(frame.path[0]).toUpperCase() === 'DSTAR*')) { this.stats.dropped++; return show({ ok: false, reason: '経路が DSTAR* だけではない' }); }
    // 送信中は、位置が続けて送られてくる。同じ局の位置は、10秒以内に続くものを捨て、最初の1回だけ送る (間が10秒以上あくと、また送る)
    if (/^[!=\/@]/.test(frame.info)) {
      const m = this.dprsLast || (this.dprsLast = new Map()), last = m.get(frame.src);
      m.set(frame.src, now);
      if (m.size > 500) for (const [k, v] of m) if (now - v > 60000) m.delete(k);
      if (last && now - last < 10000) return show({ ok: false, reason: '同じ送信中の位置（最初の1回だけ送る）' });
    }
    let gate;
    const d = cfg.dprs, conc = !!(d && d.enabled && d.concurrent); // 同時運用: D-PRS用の別のAPRS-IS接続で送る
    if (!conc && !cfg.gateRfToIs) gate = { ok: false, reason: 'RF→IS 無効' };
    else if (conc && !d.callsign) gate = { ok: false, reason: 'D-PRSのコールサイン未設定' };
    else {
      const reason = this._rfToIsReject(frame, cfg);
      if (reason) { gate = { ok: false, reason }; this.stats.dropped++; }
      else {
        // 経路の記録 (qAC など) は付けない。D-PRS のサーバーが、ログインした局名で付ける
        const line = `${frame.src}>${[frame.dest, ...frame.path].join(',')}:${frame.info.replace(/[\r\n]+/g, '')}`;
        const sent = conc ? this.io.sendDprsIS(line) : (this._sendIS(line), true);
        if (sent) { this.stats.dprsToIs++; gate = { ok: true }; } else gate = { ok: false, reason: 'D-PRS用のAPRS-ISに未接続' };
      }
    }
    show(gate);
  }
  // コール分け(デュアル運用 + コール分け + TNC2のコール設定済み)か
  _isOtherMine(parsed) { const c = this._base(); return this.splitOn(c) && parsed.type === 'message' && (parsed.to === c.callsign || parsed.to === c.station2.callsign); }
  _sendIS(l) { if (this.ctxN === 2 && this.splitOn()) { if (this.io.sendIS2) this.io.sendIS2(l); } else this.io.sendIS(l); } // コール分け: TNC2の処理は、TNC2用のAPRS-IS接続で送る
  splitOn(c = this._base()) { return !!(c.station2 && c.station2.callsign); } // TNC2のコールサインが設定されている = TNC2は、TNC1とは独立に動く
  // TNC n の自局情報 (コール分けのとき、TNC2はコール・位置・シンボル・コメントが別。PHGは使わない)
  cfgFor(n) { const c = this._base(); if (n !== 2 || !this.splitOn(c)) return c; const q = c.station2, o = { ...c }; for (const k of ST2_KEYS) if (q[k] !== undefined) o[k] = q[k]; o.isToRfRules = q.isToRfRules || []; o.rateLimit = q.rateLimit; return o; } // TNC2の設定は、TNC1と別に持つ
  onRf(frame, n = 1) {
    if (n === 2 && !this.splitOn()) return; // TNC2のコールサイン未設定のあいだは、TNC2の受信は使わない
    this.ctxN = n === 2 ? 2 : 1;
    try { this._onRf(frame, n); } finally { this.ctxN = 0; }
  }
  _onRf(frame, n = 1) {
    const cfg = this.cfg();
    if (excludedBy(cfg.excludeCalls, frame.src)) return; // 除外局は受信なしとして扱う
    const now = Date.now();
    this.stats.rfRx++;
    const hops = frame.path.filter((p) => p.endsWith('*')).length;
    const prevH = this.heard.get(frame.src), dev = identify(frame.dest, frame.info, cfg.deviceCustom) || (prevH && prevH.dev) || '';
    this.heard.set(frame.src, { t: now, tnc: n === 2 ? 2 : 1, tncMask: ((prevH && now - prevH.t < heardTtl(cfg) ? (prevH.tncMask || 0) : 0) | (n === 2 ? 2 : 1)), hops, dev, via: frame.path.filter((p) => p.endsWith('*')).join(',') }); // 経由 = 実際に中継した局(*付き)だけ。未使用の WIDE1-1 などは「直接」

    let parsed;
    try { parsed = parse(frame); } catch { parsed = { type: 'unknown' }; }
    if (/^\?IGATE\?\s*$/i.test(frame.info || '')) this._igateQuery(frame, cfg, n);

    let gate;
    if (!cfg.gateRfToIs) gate = { ok: false, reason: 'RF→IS 無効' };
    else {
      const reason = this._rfToIsReject(frame, cfg);
      if (reason) { gate = { ok: false, reason }; this.stats.dropped++; }
      else {
        const q = cfg.rxOnly ? 'qAO' : 'qAR';
        const info = frame.info.replace(/[\r\n]+/g, '');
        this._sendIS(`${frame.src}>${[frame.dest, ...frame.path, q, cfg.callsign].join(',')}:${info}`);
        this.stats.rfToIs++;
        gate = { ok: true };
      }
    }
    this._trackDx(frame, parsed, cfg, now);
    const digi = this._digipeat(frame, cfg);
    this.emit('packet', { dir: 'rf', t: now, raw: ax25.toTNC2(frame), frame, parsed, gate: gate.ok ? gate : (digi && digi.ok ? digi : gate), tnc: n === 2 ? 2 : 1 });
    this._forMe(frame, parsed, 'rf');
  }

  // ---------- デジピーター (new-N paradigm) ----------
  // fillin: 自局が最初のホップのときの WIDE1-1 のみ / wide: WIDEn-N (n,N <= 2)
  // 戻り値: 中継したら { ok:true, label:'デジ' }、中継しない理由が運用上意味を持つ場合のみ { ok:false, reason }
  _digipeat(frame, cfg) {
    if (!cfg.digipeat || !cfg.callsign) return null;
    if (!cfg.txEnabled) return { ok: false, reason: 'デジ: 送信無効' };
    const me = cfg.callsign.toUpperCase();
    if (frame.src === me) return null;
    const path = frame.path;
    if (path.length === 0 || path.length >= 8) return null;
    if (path.some((p) => norm(p).toUpperCase() === me)) { // 既に自局を通過、または自局宛の明示指定
      const i = path.findIndex((p) => !p.endsWith('*'));
      if (i < 0 || norm(path[i]).toUpperCase() !== me) return null;
    }
    const first = path.findIndex((p) => !p.endsWith('*'));
    if (first < 0) return null; // 全て使用済み
    const entry = norm(path[first]).toUpperCase();
    if (RF_TO_IS_BLOCK.has(entry) || entry === 'TCPIP' || /^Q[A-Z]{2}$/.test(entry)) return null;

    let newPath = null;
    if (entry === me) {
      newPath = [...path.slice(0, first), `${me}*`, ...path.slice(first + 1)];
    } else {
      const m = /^WIDE([1-7])-([1-7])$/.exec(entry);
      if (m) {
        const n = +m[1], left = +m[2];
        const fillOk = cfg.digiMode !== 'wide' && n === 1 && left === 1 && first === 0;
        const wideOk = cfg.digiMode === 'wide' && n <= 2 && left <= n;
        if (fillOk || wideOk) {
          const rest = left - 1;
          const next = rest === 0 ? `WIDE${n}*` : `WIDE${n}-${rest}`;
          newPath = [...path.slice(0, first), `${me}*`, next, ...path.slice(first + 1)];
        } else if (cfg.digiMode === 'wide' || n === 1) {
          return { ok: false, reason: 'デジ: WIDEn-N 範囲外' };
        }
      }
    }
    let uiKind = '';
    if (!newPath) { // UIflood: 自局コールを入れず残りホップだけ減らす / UItrace: 自局コールを残しながら減らす
      const flood = String(cfg.uiFlood || '').toUpperCase(), trace = String(cfg.uiTrace || '').toUpperCase();
      for (const [alias, kind] of [[flood, 'flood'], [trace, 'trace']]) {
        if (!alias || !/^[A-Z]{1,6}$/.test(alias)) continue;
        const m = new RegExp(`^${alias}([1-7])-([1-7])$`).exec(entry);
        if (!m) continue;
        const n = +m[1], left = +m[2], rest = left - 1;
        if (left > n) return { ok: false, reason: `デジ: ${alias}${n}-${left} 範囲外` };
        const next = rest === 0 ? `${alias}${n}*` : `${alias}${n}-${rest}`;
        newPath = kind === 'flood'
          ? [...path.slice(0, first), next, ...path.slice(first + 1)]
          : [...path.slice(0, first), `${me}*`, next, ...path.slice(first + 1)];
        uiKind = alias;
        break;
      }
      if (uiKind) { // 中継の上限 (件/分)
        const lim = Number(cfg.uiLimit) > 0 ? Number(cfg.uiLimit) : 10, t = Date.now();
        this.uiTimes = this.uiTimes.filter((x) => t - x < 60000);
        if (this.uiTimes.length >= lim) return { ok: false, reason: `デジ: ${uiKind} 上限 ${lim}件/分` };
      }
    }
    if (!newPath || newPath.length > 8) return null;
    if (this._seen(this.digiSeen, `${this.ctxN === 2 ? '2|' : ''}${frame.src}>${frame.dest}:${frame.info}`)) return { ok: false, reason: 'デジ: 重複' };
    this.queueRf(ax25.toTNC2({ src: frame.src, dest: frame.dest, path: newPath, info: frame.info }), { prio: true, role: 'digi', targets: [this.ctxN === 2 ? 2 : 1], fixed: true, meta: { rxPort: frame.rxPort } });
    this.stats.digipeated++;
    if (uiKind) this.uiTimes.push(Date.now());
    return { ok: true, label: uiKind ? `デジ(${uiKind})` : 'デジ' };
  }

  _rfToIsReject(frame, cfg) {
    if (!this._base().callsign) return '自局コール未設定';
    const blk = this._rfBlock(cfg);
    for (const p of frame.path) {
      const u = norm(p).toUpperCase();
      if (blk.has(u) || /^Q[A-Z]{2}$/.test(u)) return `パスに ${u}`;
    }
    if (!frame.info) return '情報部なし';
    if (frame.info[0] === '}') return 'サードパーティ';
    if (frame.info[0] === '?') return 'クエリ';
    if (frame.src === cfg.callsign || frame.src === this.cfgFor(2).callsign) return '自局発';
    if (this._seen(this.dedup, `${this.ctxN === 2 ? '2|' : ''}${frame.src}>${frame.dest}:${frame.info}`)) return '重複';
    return null;
  }

  // ---------- APRS-IS 受信 ----------
  onIs(line, n = 1) {
    if (n === 2 && !this.splitOn()) return;
    this.ctxN = n === 2 ? 2 : 0;
    try { this._onIs(line); } finally { this.ctxN = 0; }
  }
  _onIs(line) {
    line = line.replace(/[\r\n]+$/, '');
    if (!line) return;
    if (line[0] === '#') { this.emit('server', line); return; }
    const frame = ax25.parseTNC2(line);
    if (!frame) return;
    const cfg = this.cfg();
    if (excludedBy(cfg.excludeCalls, frame.src)) return;
    this.stats.isRx++;
    let parsed;
    try { parsed = parse(frame); } catch { parsed = { type: 'unknown' }; }
    let gate = null;
    if (parsed.type === 'message' && parsed.to === cfg.callsign) {
      this._forMe(frame, parsed, 'is');
    } else if (this._isOtherMine(parsed)) { // もう片方のコール宛 (そちらのAPRS-IS接続で処理する)
      gate = null;
    } else {
      if (cfg.gateIsToRf && parsed.type === 'message') gate = this._maybeGateToRf(frame, parsed, cfg);
      if (!(gate && gate.ok)) gate = this._gateByRules(frame, parsed, cfg) || gate;
    }
    this.emit('packet', { dir: 'is', t: Date.now(), raw: line, frame, parsed, gate });
  }

  _maybeGateToRf(frame, parsed, cfg) {
    const now = Date.now();
    if (excludedBy(cfg.excludeCalls, parsed.to)) return null;
    const h = this.heard.get(parsed.to);
    if (!h || now - h.t > heardTtl(cfg)) return null; // 宛先がローカルにいない（通常ケース、ログ不要）
    if (!((h.tncMask || 1) & (this.ctxN === 2 ? 2 : 1))) return null; // そのAPRS-IS接続のTNCで聞こえていない局宛は出さない
    if (!cfg.txEnabled) return { ok: false, reason: '送信無効' };
    if (h.hops > this._localMaxHops(cfg)) return { ok: false, reason: 'デジ経由が多い' };
    const sh = this.heard.get(frame.src);
    if (sh && now - sh.t < heardTtl(cfg) && ((sh.tncMask || 3) & (this.ctxN === 2 ? 2 : 1))) return { ok: false, reason: '送信元がRFローカル' }; // 聞こえたのが別のTNCなら、除外しない
    for (const p of frame.path) {
      if (IS_TO_RF_BLOCK.has(norm(p).toUpperCase())) return { ok: false, reason: `パスに ${norm(p)}` };
    }
    if (frame.info.length > 250) return { ok: false, reason: '長すぎ' };
    if (this._seen(this.dedup, `tx:${this.ctxN === 2 ? '2|' : ''}${frame.src}>${frame.dest}:${frame.info}`)) return { ok: false, reason: '重複' };
    const lim = this._msgLimitReject(cfg, now); // ローカル局宛メッセージの、別枠の局数制限
    if (lim) return { ok: false, reason: lim };
    this.msgLog.push(now); this.msgGated++;
    const gn = this.ctxN === 2 ? 2 : 1, gc = cfg; // そのAPRS-IS接続のTNCの設定(コール・経路)で出す
    const outer = `${gc.callsign}>${TOCALL}${cfg.gatePath ? ',' + cfg.gatePath : ''}`;
    const inner = `${frame.src}>${frame.dest},TCPIP,${gc.callsign}*`;
    this.queueRf(`${outer}:}${inner}:${frame.info}`, { role: 'gate', targets: [gn], meta: { portCall: parsed.to } }); // 2つのポートがあるときは、その局が最後に聞こえたポートへ
    this.stats.isToRf++;
    return { ok: true };
  }

  // ローカル局とみなす、デジピーターの最大段数 (0 = 直接聞こえた局だけ)
  _localMaxHops(cfg) { const v = Number(cfg && cfg.localMaxDigis); return Number.isFinite(v) && v >= 0 ? Math.min(8, Math.floor(v)) : MAX_HOPS; }
  // ローカル局宛メッセージの局数制限 (1/2/3分間。0 = 制限しない)。超えたら、その理由を返す
  _msgLimitReject(cfg, now) {
    const lim = [[60000, cfg.msgMin1, 8, 1], [120000, cfg.msgMin2, 12, 2], [180000, cfg.msgMin3, 16, 3]];
    this.msgLog = this.msgLog.filter((t) => now - t < 180000);
    for (const [ms, v, d, m] of lim) {
      const max = Number.isFinite(+v) && v !== '' && v !== null ? Math.floor(+v) : d;
      if (max > 0 && this.msgLog.filter((t) => now - t < ms).length >= max) return `メッセージの上限 ${m}分間に${max}通`;
    }
    return null;
  }
  // ISへ出さない経路の名前 (TCPIP・TCPXX は固定。NOGATE・RFONLY などは、設定で変えられる)
  _rfBlock(cfg) {
    const s = new Set(RF_TO_IS_FIXED), v = cfg && typeof cfg.noGate === 'string' ? cfg.noGate : NOGATE_DEFAULT;
    for (const x of v.split(/[,\s]+/)) if (x.trim()) s.add(x.trim().toUpperCase());
    return s;
  }

  // ---------- IGate のステータス (能力フレーム) ----------
  // 受け持つ局数 (LOC_CNT)・ローカル局宛に出したメッセージの数 (MSG_CNT)。n: 1/2
  capsInfo(n = 1, local = '') {
    const sv = this.ctxN; this.ctxN = n === 2 ? 2 : 0;
    try {
      const cfg = this.cfg(), now = Date.now(), mx = this._localMaxHops(cfg), bit = n === 2 ? 2 : 1;
      let loc = 0;
      for (const [, h] of this.heard) if (now - h.t <= heardTtl(cfg) && h.hops <= mx && ((h.tncMask || 3) & bit)) loc++;
      return `<IGATE,MSG_CNT=${this.msgGated},LOC_CNT=${loc}${local ? `,LOCAL=${local}` : ''}`;
    } finally { this.ctxN = sv; }
  }
  // APRS-IS へ、能力フレームを送る (「IGate のステータスを送る」がONのとき)
  sendCapsIs(n = 1) {
    if (n === 2 && !this.splitOn()) return false;
    const c = this.cfgFor(n === 2 ? 2 : 1);
    if (!c.igateStatus || !c.callsign || c.rxOnly) return false;
    const line = `${c.callsign}>${TOCALL},TCPIP*:${this.capsInfo(n)}`;
    if (n === 2) { if (this.io.sendIS2) this.io.sendIS2(line); } else this.io.sendIS(line);
    return true;
  }
  // RF で ?IGATE? の問い合わせを聞いたとき: ばらつかせた時間のあとに、位置、その15秒後に能力フレームを、RFで返す
  _igateQuery(frame, cfg, n) {
    if (!cfg.igateStatus || !cfg.txEnabled || !cfg.callsign) return;
    const now = Date.now(), nn = n === 2 ? 2 : 1;
    if (now - this.capsAt < CAPS_QUERY_GAP) return;
    this.capsAt = now;
    const h = this.heard.get(frame.src), local = h && h.hops <= this._localMaxHops(cfg) ? frame.src : '';
    const delay = this.capsDelayMs != null ? this.capsDelayMs : CAPS_MIN_DELAY + Math.random() * CAPS_RAND_DELAY;
    this.emit('info-log', `?IGATE? の問い合わせを聞きました (${frame.src})。${Math.round(delay / 1000)}秒後に、位置と IGate のステータスをRFで返します`);
    const t1 = setTimeout(() => {
      try { this.beacon('rf', nn); } catch { /* ignore */ }
      const t2 = setTimeout(() => {
        try {
          const c = this.cfgFor(nn);
          if (!c.igateStatus || !c.txEnabled) return;
          this.queueRf(`${c.callsign}>${[TOCALL, ...IGate.parsePath(c.beaconPath)].join(',')}:${this.capsInfo(nn, local)}`, { targets: [nn], fixed: true, meta: { rxPort: frame.rxPort } });
        } catch (e) { this.emit('error-log', `IGate のステータスをRFへ送れません: ${e.message}`); }
      }, this.capsAfterMs != null ? this.capsAfterMs : CAPS_AFTER_POSIT);
      if (t2.unref) t2.unref();
    }, delay);
    if (t1.unref) t1.unref();
  }

  // ---------- 吐き出しルール (APRS-IS → RF) ----------
  // rule: { name, type:'any|position|status|message|weather', calls:'JA6*,JA1ABC', miceMessages:['In Service'], symbols:['car'], minSpeedKmh, intervalMin, path, enabled }
  // 指定された条件すべてに当てはまる局だけが対象 (AND)。空の条件は「問わない」。calls/miceMessages/symbols/minSpeedKmh が全部空のルールは無効。
  _ruleMatches(rule, frame, parsed) {
    if (parsed.type === 'message') return false; // メッセージ(ACK/REJを含む)は、ルールの対象外（宛先がRFで聞こえている局のときだけ、通常の吐き出しが扱う）
    if (rule.type && rule.type !== 'any' && parsed.type !== rule.type) return false;
    const calls = String(rule.calls || '').split(/[,\s]+/).filter(Boolean);
    const msgs = Array.isArray(rule.miceMessages) ? rule.miceMessages : [];
    const syms = Array.isArray(rule.symbols) ? rule.symbols : [];
    const minSp = Number(rule.minSpeedKmh) || 0;
    const objs = String(rule.objects || '').split(/[,\s]+/).filter(Boolean), dests = String(rule.dests || '').split(/[,\s]+/).filter(Boolean);
    if (!calls.length && !msgs.length && !syms.length && !(minSp > 0) && !objs.length && !dests.length) return false;
    if (objs.length && !(parsed.object && objs.some((p) => patRe(p).test(String(parsed.object).toUpperCase())))) return false; // オブジェクトの名前
    if (dests.length && !dests.some((p) => patRe(p).test(String(frame.dest || '').toUpperCase()))) return false; // 宛先アドレス
    if (calls.length) {
      const names = [frame.src.toUpperCase()];
      if (parsed.object) names.push(String(parsed.object).toUpperCase());
      if (!calls.some((p) => names.some((n) => patRe(p).test(n)))) return false;
    }
    if (msgs.length && !(parsed.micE && msgs.includes(parsed.miceMessage))) return false;
    if (syms.length && !(parsed.code && symbolMatch(syms, parsed.table, parsed.code))) return false;
    if (minSp > 0 && Number.isFinite(parsed.speed) && parsed.speed * 1.852 < minSp) return false; // 速度が分からない局は対象に含める
    return true;
  }

  _gateByRules(frame, parsed, cfg) {
    const rules = cfg.isToRfRules;
    if (!Array.isArray(rules) || !rules.length || !cfg.callsign) return null;
    const me = cfg.callsign.toUpperCase();
    for (const rule of rules) {
      if (!rule.enabled || !this._ruleMatches(rule, frame, parsed, cfg)) continue;
      const skip = (why) => ({ ok: false, rule: true, reason: `ルール「${rule.name}」: ${why}` });
      if (!cfg.txEnabled) return skip('RF送信が無効（設定の「RF送信を許可」をON）');
      if (frame.src.toUpperCase() === me) return skip('自局のパケット');
      for (const p of frame.path) {
        const u = norm(p);
        if (IS_TO_RF_BLOCK.has(u) || u === me) return skip(`経路に ${u}（出さない）`); // NOGATE等・自局経由(ループ)
      }
      if (!frame.info || frame.info.length > 250) return skip('情報部が長すぎる');
      const now = Date.now();
      const h = this.heard.get(frame.src);
      if (h && now - h.t < heardTtl(cfg) && ((h.tncMask || 3) & (this.ctxN === 2 ? 2 : 1))) return skip('RFで聞こえている局'); // 別のTNCで聞こえた局は、除外しない // 既にRFで聞こえている局は不要
      let pathList;
      try { pathList = IGate.parsePath(rule.path == null || rule.path === '' ? cfg.gatePath : rule.path); }
      catch { return skip('経路が不正'); }
      // 同じパケットが、別々のiGate経由で2回届くことがある (経路の記録が違うため、サーバーは重複と見なさない)。直近30秒に出したものは、もう出さない
      const dk = `rule:${this.ctxN === 2 ? '2|' : ''}${frame.src}>${frame.dest}:${frame.info}`, dt = this.dedup.get(dk);
      if (dt && now - dt < DEDUP_TTL) return skip('重複（直近30秒に同じパケットを出した）');
      // 吐き出し局数の制御 (全ルール合計・重複局は1局として数える)
      const rl = this.rateLimits(cfg);
      if (now < this.pausedUntil) return { ok: false, rule: true, reason: `吐き出し休止中 (残り${Math.ceil((this.pausedUntil - now) / 1000)}秒)` };
      const cnt = this.ruleCounts(now);
      const callKey = parsed.object || frame.src;
      const counted = this.ruleLog.some((e) => e.call === callKey && now - e.t < 60000); // 直近1分に数えた局は、枠を増やさない
      if (!counted && cnt.c1 >= rl.min1) return { ok: false, rule: true, reason: `1分間の上限 ${rl.min1}局` };
      if (!counted && cnt.c2 >= rl.min2) return { ok: false, rule: true, reason: `2分間の上限 ${rl.min2}局` };
      if (!counted && cnt.c3 >= rl.min3) { this._pause(now); return { ok: false, rule: true, reason: `3分間の上限 ${rl.min3}局 → 休止` }; }
      this.ruleLog.push({ t: now, call: parsed.object || frame.src });
      this._seen(this.dedup, dk);
      for (const gn of [this.ctxN === 2 ? 2 : 1]) { const gc = cfg; this.queueRf(`${gc.callsign}>${[TOCALL, ...pathList].join(',')}:}${frame.src}>${[frame.dest, 'TCPIP', gc.callsign + '*'].join(',')}:${frame.info}`, { role: 'gate', targets: [gn], meta: { rxPort: rule.port || 0 } }); }
      this.stats.ruleGated++;
      if (this.ruleCounts(now).c3 >= rl.min3) this._pause(now); // 3分間の上限に達した → 以後3分間は休止
      return { ok: true, rule: true, label: `ルール:${rule.name}` };
    }
    return null;
  }

  rateLimits(cfg) {
    const r = (cfg && cfg.rateLimit) || {};
    const v = (x, d) => (Number.isFinite(+x) && +x >= 1 ? Math.floor(+x) : d);
    return { min1: v(r.min1, RATE_DEFAULT.min1), min2: v(r.min2, RATE_DEFAULT.min2), min3: v(r.min3, RATE_DEFAULT.min3) };
  }

  // 直近1/2/3分間に吐き出した局数 (重複局は1局)
  ruleCounts(now = Date.now()) {
    this.ruleLog = this.ruleLog.filter((e) => now - e.t < 180000);
    const n = (ms) => new Set(this.ruleLog.filter((e) => now - e.t < ms).map((e) => e.call)).size;
    return { c1: n(60000), c2: n(120000), c3: n(180000) };
  }

  _pause(now) {
    if (now < this.pausedUntil) return;
    this.pausedUntil = now + RATE_PAUSE_MS;
    this.emit('rate-pause', { until: this.pausedUntil });
  }

  resume(n = 1) { const sv = this.ctxN; this.ctxN = n === 2 ? 2 : 0; try { this.pausedUntil = 0; this.ruleLog = []; } finally { this.ctxN = sv; } }

  rateStatus(n = 1) {
    const now = Date.now(), sv = this.ctxN; this.ctxN = n === 2 ? 2 : 0;
    try { return { ...this.ruleCounts(now), limits: this.rateLimits(this.cfg()), pausedUntil: this.pausedUntil > now ? this.pausedUntil : 0 }; } finally { this.ctxN = sv; }
  }

  // ---------- 自局宛メッセージ ----------
  _forMe(frame, parsed, medium) {
    const cfg = this.cfg();
    if (parsed.type === 'message' && cfg.callsign && parsed.to !== cfg.callsign && parsed.to.split('-')[0] === cfg.callsign.split('-')[0] && !parsed.isAck && !parsed.isRej) {
      this.emit('info-log', `宛先のSSIDが違うため、自局宛として扱いません: 宛先 ${parsed.to} / 自局 ${cfg.callsign}（${frame.src} からのメッセージ）`);
    }
    if (parsed.type !== 'message' || !cfg.callsign || parsed.to !== cfg.callsign) return;
    if (parsed.isAck || parsed.isRej) {
      this.emit('ack', { from: frame.src, id: parsed.ackId, rej: parsed.isRej });
      const pm = this.pending.get(parsed.ackId);
      if (pm && pm.to.split('-')[0] === frame.src.split('-')[0].toUpperCase()) { this.pending.delete(parsed.ackId); this.emit('msg-status', { id: parsed.ackId, status: parsed.isRej ? 'rej' : 'ack', tries: pm.tries }); }
      return;
    }
    this.emit('info-log', `自局宛メッセージを受信 (${medium === 'rf' ? 'RF' : 'IS'}) ${frame.src}: ${parsed.text}${parsed.id ? '{' + parsed.id : '（番号なし）'}`);
    // APRSクエリ(?APRSP など)には、ACKを返さず、答え(返信)だけを返す
    const isQuery = cfg.msgCommands !== false && IGate.QUERY_RE.test(parsed.text || '');
    if (parsed.id && !isQuery) this._sendAck(frame.src, parsed.id, medium, cfg, frame);
    if (this._seen(this.msgSeen, `${this.ctxN === 2 ? '2|' : ''}${frame.src}|${parsed.id}|${parsed.text}`, 60000)) return;
    this.emit('message', { t: Date.now(), from: frame.src, text: parsed.text, id: parsed.id, via: medium });
    if (this._command(frame, parsed, medium, cfg)) return; // コマンドには、自動返信ではなくコマンドの答えを返す
    this._autoReply(frame, parsed, medium, cfg);
  }

  // ---------- メッセージのコマンド: ?APRSP ?APRSS ?APRSD ?PING? ?APRST ----------
  // 自局宛のメッセージの本文がコマンドなら、来た経路(RF→RF / IS→IS)で答える。同じ相手へは60秒に1回まで。
  _command(frame, parsed, medium, cfg) {
    if (cfg.msgCommands === false) return false;
    const m = IGate.QUERY_RE.exec(parsed.text || '');
    if (!m) return false;
    const cmd = m[1].toUpperCase(), src = frame.src, base = src.split('-')[0].toUpperCase(), now = Date.now();
    this.cmdTimes = this.cmdTimes || new Map();
    const ckey = `${this.ctxN === 2 ? '2|' : ''}${base}|${cmd}`, last = this.cmdTimes.get(ckey); // 同じ相手の同じコマンドは60秒に1回まで(別のコマンドは続けて答える)
    if (last && now - last < 60000) { this.emit('info-log', `コマンド ?${cmd} を見合わせました（${src} の同じコマンドは60秒に1回まで）`); return true; }
    this.cmdTimes.set(ckey, now);
    const via = medium === 'rf' ? 'rf' : 'is';
    const path = via === 'rf' ? this._replyPath(frame, cfg) : [];
    this.emit('info-log', `コマンド ?${cmd} を受信 (${via === 'rf' ? 'RF' : 'IS'}) ${src}`);
    setTimeout(this._inCtx(this.ctxN, () => {
      try {
        if (via === 'rf' && !cfg.txEnabled) { this.emit('info-log', `?${cmd} に答えられません: RF送信が無効です`); return; }
        if (via === 'is' && cfg.rxOnly) { this.emit('info-log', `?${cmd} に答えられません: APRS-IS が受信専用です`); return; }
        if (cmd === 'APRSP') {
          if (!cfg.lat && !cfg.lon) return this._cmdText(src, '位置が未設定です', via, path, cfg);
          this._cmdRaw(this.beaconInfo(), via, path, cfg, src);
        } else if (cmd === 'APRSS') {
          const st = (this.dxText(cfg) || cfg.comment || 'iGateX').slice(0, 60);
          this._cmdRaw(`>${st}`, via, path, cfg, src);
        } else if (cmd === 'APRSD') {
          const now2 = Date.now();
          const calls = [...this.heard.entries()].filter(([c, h]) => h.hops === 0 && now2 - h.t <= heardTtl(cfg) && ((h.tncMask || 3) & (this.ctxN === 2 ? 2 : 1))).sort((a, b) => b[1].t - a[1].t).map(([c]) => c);
          if (!calls.length) return this._cmdText(src, 'None', via, path, cfg);
          // 仕様(と UI-View)の書式: 「Directs= 局1 局2 ...」(= のあとに空白)。67文字ごとに分けて、最大3通
          const lines = []; let cur = 'Directs=';
          for (const c of calls) { if ((cur + ' ' + c).length > 67) { lines.push(cur); cur = 'Directs='; } cur += ' ' + c; }
          if (cur !== 'Directs=') lines.push(cur);
          lines.slice(0, 3).forEach((l) => this._cmdText(src, l, via, path, cfg));
        } else { // APRST / PING
          const p = (frame.path || []).join(',');
          this._cmdText(src, `${src}>${frame.dest}${p ? ',' + p : ''}`.slice(0, 67), via, path, cfg); // 仕様の例どおり、経路そのもの (例 KH2Z>APxxxx,DIGI1,WIDE*)
        }
      } catch (e) { this.emit('error-log', `コマンド ?${cmd} に答えられませんでした: ${e.message}`); }
    }), AUTO_REPLY_DELAY);
    return true;
  }
  _cmdText(to, text, via, path, cfg) { // 番号なしのメッセージ(再送しない)
    this.emit('info-log', `コマンドの返信 (${via === 'rf' ? 'RF' : 'IS'}) → ${to}: ${text}${via === 'rf' && path.length ? ' / 経路 ' + path.join(',') : ''}`);
    this._txMsg(`:${to.padEnd(9)}:${text.replace(/[\r\n{|~]/g, ' ').slice(0, 67)}`, via, path, true);
  }
  _inCtx(cn, fn) { return () => { const sv = this.ctxN; this.ctxN = cn; try { fn(); } finally { this.ctxN = sv; } }; } // 遅れて動く処理も、受信したTNCの設定で動かす
  _rfTargets(call) { if (this.ctxN === 1 || this.ctxN === 2) return [this.ctxN]; /* TNCは1対1: 来たTNCへ返す */ const h = call && this.heard.get(call); const l = h ? maskList(h.tncMask) : []; return l.length ? l : undefined; } // 相手が聞こえたTNCへ返す
  _cmdRaw(info, via, path, cfg, to) { // 位置・ステータスなどのパケット
    this.emit('info-log', `コマンドの返信 (${via === 'rf' ? 'RF' : 'IS'}): ${info.slice(0, 60)}${via === 'rf' && path.length ? ' / 経路 ' + path.join(',') : ''}`);
    if (via === 'is') this._sendIS(`${cfg.callsign}>${TOCALL},TCPIP*:${info}`);
    else this.queueRf(`${cfg.callsign}>${[TOCALL, ...path].join(',')}:${info}`, { targets: this._rfTargets(to), meta: { portCall: to } });
  }

  // 自動返信: 受信の1秒後に、同じ経路(RFで来たらRF、ISで来たらIS)で返す。
  // 相手の本文が「AA:」で始まる(相手も自動返信)ときは返さない(やりとりが延々と続くのを防ぐ)。同じメッセージ(同じ相手・同じ番号)には1回だけ。
  _autoReply(frame, parsed, medium, cfg) {
    if (cfg.autoReply === false) return;
    const text = String(cfg.autoReplyText || 'AA:Msg Acked');
    // ループ防止: 自動返信(AA:)・ACK/REJに見えるもの・番号なし(返事を求めていない)メッセージには返さない
    if (/^\s*(AA:|ack|rej)/i.test(parsed.text || '') || !parsed.id) return;
    if (frame.src.toUpperCase() === cfg.callsign.toUpperCase()) return;
    // 最後の砦: 同じ相手へは、60秒に1回まで・10分に5回まで
    const now = Date.now(), base = (this.ctxN === 2 ? '2|' : '') + frame.src.split('-')[0].toUpperCase();
    const hist = (this.autoHist.get(base) || []).filter((x) => now - x < 600000);
    if (hist.length >= 5 || (hist.length && now - hist[hist.length - 1] < 60000)) { this.emit('error-log', `自動返信を見合わせました（${frame.src} へ短時間に返信しすぎ）`); return; }
    hist.push(now); this.autoHist.set(base, hist);
    const key = `${this.ctxN === 2 ? "2|" : ""}` + (parsed.id ? `${frame.src}|${parsed.id}` : `${frame.src}||${parsed.text}`);
    if (this._seen(this.autoSeen, key, parsed.id ? 3600000 : 60000)) return;
    const via = medium === 'rf' ? 'rf' : 'is';
    setTimeout(this._inCtx(this.ctxN, () => {
      try {
        // 自動返信は「番号なし」のメッセージで1回だけ送る。APRSでは、番号のないメッセージにはACKを返さず、再送もしないので、
        // 相手の無線機やソフトからACKや自動返信が返って来ない (番号つきで送ると相手がACKを返し、やりとりが続いてしまう)。
        const info = `:${frame.src.padEnd(9)}:${text.replace(/[\r\n{|~]/g, ' ').slice(0, 67)}`;
        this._txMsg(info, via, via === 'rf' ? this._replyPath(frame, cfg) : [], false);
        this.emit('auto-reply', { to: frame.src, text, id: undefined, via });
      } catch (e) { this.emit('error-log', `自動返信できませんでした: ${e.message}`); }
    }), AUTO_REPLY_DELAY);
  }

  // 届いた経路を逆にたどる: パスのうち、実際に中継してくれたデジピーターだけを逆順にする。
  // WIDEn・TRACEn などの総称は除き、直接届いた(中継なし)ときは経路なしで返す。最大2つ。
  _replyPath(frame, cfg) {
    const me = String(cfg.callsign || '').toUpperCase();
    const used = (frame.path || []).filter((p) => p.endsWith('*')).map((p) => norm(p).replace(/\*$/, '').toUpperCase())
      .filter((p) => p && p !== me && !/^(WIDE|TRACE|RELAY|TCPIP|TCPXX|NOGATE|RFONLY|Q[A-Z]{2})/.test(p));
    return used.reverse().slice(0, 2);
  }

  _sendAck(to, id, medium, cfg, frame) {
    const info = `:${to.padEnd(9)}:ack${id}`;
    if (medium === 'rf') {
      if (!cfg.txEnabled) { this.emit('info-log', `ACK(${id}) を ${to} へ返せません: RF送信が無効です（設定の「RF送信を有効にする」をオンに）`); return; }
      const line = `${cfg.callsign}>${[TOCALL, ...(frame ? this._replyPath(frame, cfg) : [])].join(',')}:${info}`;
      this.queueRf(line, { prio: true, targets: this._rfTargets(to), meta: { portCall: to } }); // ACKは待たせない
      this.emit('info-log', `ACK を RF へ送ります: ${line}`);
    } else {
      if (cfg.rxOnly) { this.emit('info-log', `ACK(${id}) を ${to} へ返せません: APRS-IS が受信専用です（設定の「受信専用」をオフに）`); return; }
      this._sendIS(`${cfg.callsign}>${TOCALL},TCPIP*:${info}`);
      this.emit('info-log', `ACK を APRS-IS へ送りました: ${to} ack${id}`);
    }
  }

  // ---------- 送信 ----------
  // 送信待ち。デジピート(prio)は聞こえてすぐ送るのが本来なので、ほかの送信より先に出し、
  // 待たされすぎた(DIGI_MAX_WAIT)ものは、もう意味がないので捨てる。行列がいっぱいのときは、ほかの送信を捨てる。
  queueRf(tnc2, opts = {}) {
    { const dc = this.cfg(); if (dc.dprs && dc.dprs.enabled && !dc.dprs.concurrent) return; } // D-PRSモード中は、RFへ一切送らない
    let targets = opts.targets;
    if (!opts.fixed && this.splitOn()) { // コール分け: 送信元のコールで、出すTNCが決まる (TNC1のコール→TNC1 / TNC2のコール→TNC2)
      const n = tnc2.split('>')[0].toUpperCase() === this._base().station2.callsign.toUpperCase() ? 2 : 1;
      targets = targets && targets.length ? targets.filter((x) => x === n) : [n];
      if (!targets.length) return;
    }
    const item = { tnc2, prio: !!opts.prio, at: Date.now(), role: opts.role || 'beacon', targets, meta: opts.meta };
    if (this.txq.length >= MAX_TXQ) {
      const i = item.prio ? this.txq.findIndex((x) => !x.prio) : -1;
      if (i < 0) { this.stats.dropped++; this.emit('error-log', 'RF送信キューがいっぱいのため、送信を破棄しました'); return; }
      this.txq.splice(i, 1); this.stats.dropped++;
    }
    if (item.prio) {
      const k = this.txq.findIndex((x) => !x.prio);
      if (k < 0) this.txq.push(item); else this.txq.splice(k, 0, item);
      if (this.txTimer && this.lastWasPrio !== true) { clearTimeout(this.txTimer); this.txTimer = null; } // 待ち時間を飛ばして、すぐ送る
    } else this.txq.push(item);
    this._pump();
  }

  _pump() {
    if (this.txTimer) return;
    let item;
    while ((item = this.txq.shift())) {
      if (item.prio && Date.now() - item.at > DIGI_MAX_WAIT) { this.stats.digiExpired = (this.stats.digiExpired || 0) + 1; continue; }
      if (item.role === 'gate' && Date.now() - item.at > GATE_MAX_WAIT) { this.stats.gateExpired = (this.stats.gateExpired || 0) + 1; this.emit('info-log', `古くなった吐き出しを捨てました(${Math.round((Date.now() - item.at) / 1000)}秒待ち): ${item.tnc2.slice(0, 60)}`); continue; }
      break;
    }
    if (!item) return;
    const tnc2 = item.tnc2;
    try {
      this.io.sendRF(tnc2, item.role, item.targets, item.meta);
      this.stats.txFrames++;
      this.emit('info-log', `RF送信${item.prio ? '(デジピート/ACK)' : ''}: ${tnc2.slice(0, 90)} [送信キューでの待ち ${((Date.now() - item.at) / 1000).toFixed(1)}秒]`);
      const frame = ax25.parseTNC2(tnc2);
      this.emit('packet', { dir: 'tx', t: Date.now(), raw: tnc2, frame, parsed: { type: 'tx' }, gate: null });
    } catch (e) {
      this.emit('error-log', `RF送信失敗: ${e.message}`);
    }
    this.lastWasPrio = item.prio;
    this.txTimer = setTimeout(() => { this.txTimer = null; this._pump(); }, item.prio ? DIGI_SPACING : (item.role === 'gate' && Date.now() < (this.slowUntil || 0) ? TX_SPACING_SLOW : TX_SPACING));
  }

  // TNCへの書き込みが詰まったとき(igatex.js から呼ばれる): しばらく、吐き出しの間隔を長くする
  noteTxStuck() { this.slowUntil = Date.now() + SLOW_HOLD; this.emit('info-log', `TNCへの書き込みが詰まったため、吐き出しの間隔を${TX_SPACING_SLOW / 1000}秒にしました(${SLOW_HOLD / 60000}分間)`); }

  // 'WIDE1-1, WIDE2-1' → ['WIDE1-1','WIDE2-1']。不正なら例外
  static get QUERY_RE() { return /^\s*\?(APRSP|APRSS|APRSD|APRST|PING)\??\s*$/i; }
  static parsePath(str) {
    const list = String(str ?? '').split(',').map((p) => p.trim().toUpperCase()).filter(Boolean);
    if (list.length > 8) throw new Error('経路は8個までです');
    for (const p of list) if (!/^[A-Z0-9]{1,6}(-\d{1,2})?$/.test(p) || /-(1[6-9]|[2-9]\d)$/.test(p)) throw new Error(`経路が不正です: ${p}`);
    return list;
  }

  sendMessage(to, text, via = 'is', path) {
    const cfg = this.cfg();
    if (!cfg.callsign) throw new Error('自局コールが未設定です');
    to = to.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,6}(-\d{1,2})?$/.test(to)) throw new Error('宛先コールが不正です');
    if (to === String(cfg.callsign).trim().toUpperCase()) throw new Error('自局宛には送れません（応答が返らないため）');
    text = text.replace(/[\r\n{|~]/g, ' ').slice(0, 67);
    if (!text.trim()) throw new Error('本文が空です');
    if ((via === 'rf' || via === 'both') && !cfg.txEnabled) throw new Error('RF送信が無効です（設定で有効化してください）');
    if ((via === 'is' || via === 'both') && cfg.rxOnly) throw new Error('受信専用になっているため、APRS-IS経由では送れません（設定の「受信専用」をOFFに）');
    const rfPath = (path === undefined || path === null) ? IGate.parsePath(cfg.beaconPath) : IGate.parsePath(path);
    this.msgId = (this.msgId % 99) + 1; // 1〜99 でひとまわり
    const id = String(this.msgId);
    const info = `:${to.padEnd(9)}:${text}{${id}`;
    this._txMsg(info, via, rfPath, true);
    this.pending.set(id, { to, info, via, rfPath, tries: 1, max: via === 'is' ? 2 : MSG_RETRY.length + 1, next: Date.now() + MSG_RETRY[0] * 1000 });
    return { id, to, text, path: rfPath.join(',') };
  }
  _txMsg(info, via, rfPath, show) {
    const cfg = this.cfg();
    if (via === 'is' || via === 'both') {
      const line = `${cfg.callsign}>${TOCALL},TCPIP*:${info}`;
      this._sendIS(line);
      if (show) this.emit('packet', { dir: 'tx', t: Date.now(), raw: line + '  [IS]', frame: ax25.parseTNC2(line), parsed: { type: 'tx' }, gate: null });
    }
    if (via === 'rf' || via === 'both') {
      this.queueRf(`${cfg.callsign}>${[TOCALL, ...rfPath].join(',')}:${info}`, { targets: this._rfTargets(info.slice(1, 10).trim()), meta: { portCall: info.slice(1, 10).trim() } });
    }
  }
  // 応答(ACK)が来るまで、30秒→1分→2分→4分の間隔で再送する（最大5回。APRS-ISのみの送信は、再送1回=計2回）。5秒ごとに呼ぶ
  msgTick(now = Date.now()) {
    for (const [id, m] of this.pending) {
      if (now < m.next) continue;
      if (m.tries >= (m.max || MSG_RETRY.length + 1)) { this.pending.delete(id); this.emit('msg-status', { id, status: 'timeout', tries: m.tries }); continue; }
      try { this._txMsg(m.info, m.via, m.rfPath, false); } catch { /* 送れない状態でも次回また試す */ }
      m.tries++; m.next = now + (MSG_RETRY[m.tries - 1] || MSG_RETRY[MSG_RETRY.length - 1]) * 1000;
      this.emit('msg-status', { id, status: 'retry', tries: m.tries });
    }
  }

  beaconInfo(c = this._base()) {
    const phg = c.phg && c.phg.enabled ? `PHG${phgDigits(c.phg.power, c.phg.height, c.phg.gain, c.phg.dir, c.phg.rate).code}/` : '';
    return '!' + formatPosition(c.lat, c.lon, c.symbolTable || 'I', c.symbolCode || '&') + phg + (phg ? String(c.comment || '').slice(0, 43 - phg.length) : (c.comment || ''));
  }

  // which: 'is'=インターネット側のみ / 'rf'=RF側のみ / 'both'=両方。各側の間隔が0なら、その側へは送らない。n: 1=TNC1 / 2=TNC2 (TNC2は、自分のコール・位置・間隔・経路で送る)
  beacon(which = 'both', n = 1) {
    if (n === 2 && !this.splitOn()) return false;
    const c = this.cfgFor(n === 2 ? 2 : 1), two = n === 2, sendIS = (l) => (two ? (this.io.sendIS2 && this.io.sendIS2(l)) : this.io.sendIS(l));
    if (!c.callsign || (!c.lat && !c.lon)) return false;
    const info = this.beaconInfo(c);
    const r = { is: '送らない', rf: '送らない' }; // 結果の説明（画面に表示する）
    if (which !== 'rf') { if (c.beaconIsMin !== 0) { sendIS(`${c.callsign}>${TOCALL},TCPIP*:${info}`); r.is = '送信'; this.sendCapsIs(two ? 2 : 1); } else r.is = 'インターネット側の間隔が0'; }
    if (which !== 'is') {
      if (c.dprs && c.dprs.enabled && !c.dprs.concurrent) r.rf = 'D-PRSモード中は送信しません'; else if (!(c.beaconRfMin > 0)) r.rf = 'RF側の間隔が0';
      else if (!c.txEnabled) r.rf = '「RF送信を許可」がOFF';
      else {
        try { // 経路の空白などを整え、AX.25に変換できるか先に確かめる（できないときは理由を画面に出す）
          const line = `${c.callsign}>${[TOCALL, ...IGate.parsePath(c.beaconPath)].join(',')}:${info}`;
          ax25.encode(ax25.parseTNC2(line));
          this.queueRf(line, { targets: [two ? 2 : 1], fixed: true }); this.stats.beaconRf++; r.rf = '送信キューへ';
        } catch (e) { r.rf = `送信できません（${e.message}）`; this.emit('error-log', `ビーコンをRFへ送れません: ${e.message}`); }
      }
    }
    if (two) this.lastBeacon2 = r; else this.lastBeacon = r;
    return true;
  }

  // オブジェクトの送信(live=false なら取り消し)。発信元のコールは、いつもTNC1。
  // インターネット側: TNC1のビーコン設定に従って、1回だけ送る。
  // RF側: オブジェクトの「RFへ出すTNC」(o.rfTo: 1=TNC1 / 2=TNC2 / 3=両方。未設定はTNC1)に従い、出すTNCのビーコン設定(RF側の間隔・RF送信の許可・経路)で送る。
  // which: 'is' / 'rf' / 'both' (ビーコンと同じ側へ送る)。rfN: 0 = 設定のTNCすべて / 1・2 = そのTNCのビーコンの直後の送信なので、そのTNCだけ
  sendObject(o, live = true, which = 'both', rfN = 0) {
    const c = this.cfg();
    if (!c.callsign) throw new Error('自局のコールサインが未設定です');
    const info = objectInfo(o, live);
    const r = { is: '送らない', rf: '送らない' };
    if (which !== 'rf') { if (c.beaconIsMin !== 0) { this._sendIS(`${c.callsign}>${TOCALL},TCPIP*:${info}`); r.is = '送信'; } else r.is = 'インターネット側の間隔が0'; }
    if (which !== 'is') {
      const want = o.rfTo === 3 ? [1, 2] : o.rfTo === 2 ? [2] : [1];
      const ns = rfN ? want.filter((x) => x === rfN) : want, out = [];
      for (const n of ns) {
        const cn = this.cfgFor(n);
        let s;
        if (n === 2 && !(this.splitOn() && cn.callsign)) s = 'TNC2が未設定';
        else if (cn.dprs && cn.dprs.enabled && !cn.dprs.concurrent) s = 'D-PRSモード中は送信しません';
        else if (!(cn.beaconRfMin > 0)) s = 'RF側の間隔が0';
        else if (!cn.txEnabled) s = '「RF送信を許可」がOFF';
        else {
          try {
            const line = `${c.callsign}>${[TOCALL, ...IGate.parsePath(cn.beaconPath)].join(',')}:${info}`;
            ax25.encode(ax25.parseTNC2(line));
            this.queueRf(line, { targets: [n], fixed: true }); s = '送信キューへ';
          } catch (e) { s = `送信できません（${e.message}）`; this.emit('error-log', `オブジェクトをRFへ送れません: ${e.message}`); }
        }
        out.push(ns.length > 1 || n === 2 ? `TNC${n}: ${s}` : s);
      }
      if (out.length) r.rf = out.join(' / ');
    }
    return { ...r, packet: info };
  }
}

// 吐き出しの履歴・休止・UI中継の履歴は、コール分けのとき、いま処理しているTNC(ctxN)ごとに分ける
for (const k of ['msgLog', 'msgGated', 'capsAt', 'ruleLog', 'pausedUntil', 'uiTimes', 'dx', 'dxPending', 'dxLastSent', 'dxResetKey']) Object.defineProperty(IGate.prototype, k, { get() { return this.st[this.ctxN === 2 && this.splitOn() ? 2 : 1][k]; }, set(v) { this.st[this.ctxN === 2 && this.splitOn() ? 2 : 1][k] = v; } });

module.exports = { IGate, TOCALL, HEARD_TTL, excludedBy, distKm };
