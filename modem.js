'use strict';
// ソフトモデム (AFSK 1200bps / Bell 202): 音声 ⇄ AX.25 フレーム
// ブラウザ(画面)とNode(テスト)の両方で動く、依存のないDSPです。
//  復調: 1ビット幅の相関器 + クロック再生(PLL) + 感度の違う3系統(スライサー) + HDLC(フラグ・ビット詰め・CRC)
//  変調: プリアンブル(TXDELAY) + フレーム + CRC + 終端のフラグ → 位相が連続した音声
(function (root) {
  const BAUD = 1200, MARK = 1200, SPACE = 2200;

  // CRC-16/X-25 (AX.25 の FCS)
  function crc16(bytes, len) {
    let crc = 0xffff;
    for (let i = 0; i < len; i++) {
      crc ^= bytes[i];
      for (let k = 0; k < 8; k++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
    return crc;
  }
  const CRC_OK = 0xf0b8; // 受信データ(FCS込み)のCRCの残り

  // ---------- HDLC 受信 (1ビットずつ入れる) ----------
  class HdlcRx {
    constructor(onFrame) { this.onFrame = onFrame; this.reset(); this.stats = { ok: 0, crcBad: 0, abort: 0 }; }
    reset() { this.pat = 0; this.oacc = 0; this.olen = 0; this.buf = new Uint8Array(400); this.n = 0; this.inFrame = false; }
    bit(b) {
      this.pat = ((this.pat >> 1) | (b << 7)) & 0xff;
      if (this.pat === 0x7e) { // フラグ: 直前までのフレームを確かめて、次のフレームを始める
        if (this.inFrame && this.olen === 7 && this.n >= 17) this._end();
        this.inFrame = true; this.n = 0; this.olen = 0; this.oacc = 0;
        return;
      }
      if (this.pat === 0xfe || this.pat === 0xff) { if (this.inFrame) this.stats.abort++; this.inFrame = false; return; } // 1が7個以上 = 中断
      if (!this.inFrame) return;
      if ((this.pat & 0xfc) === 0x7c) return; // 1が5個のあとの0 = 詰められたビット。捨てる
      this.oacc = ((this.oacc >> 1) | (b << 7)) & 0xff;
      if (++this.olen === 8) {
        if (this.n >= this.buf.length) { this.inFrame = false; return; } // 長すぎる
        this.buf[this.n++] = this.oacc; this.olen = 0; this.oacc = 0;
      }
    }
    _end() {
      if (crc16(this.buf, this.n) === CRC_OK) { this.stats.ok++; this.onFrame(this.buf.slice(0, this.n - 2)); } else this.stats.crcBad++;
    }
  }

  // ---------- 復調 ----------
  // 感度の違う3系統(スペース側の重み)を並べ、どれかがCRCを通せば受け入れる(同じフレームは1回だけ)
  const SLICER_GAINS = [1.0, 1.8, 3.2];
  class Demod {
    constructor(sampleRate, onFrame, opts = {}) {
      this.fs = sampleRate; this.onFrame = onFrame;
      this.spb = sampleRate / BAUD; this.W = Math.max(4, Math.round(this.spb));
      this.dm = 2 * Math.PI * MARK / sampleRate; this.ds = 2 * Math.PI * SPACE / sampleRate;
      this.pm = 0; this.ps = 0;
      const W = this.W;
      this.mc = new Float64Array(W); this.ms = new Float64Array(W); this.sc = new Float64Array(W); this.ss = new Float64Array(W);
      this.sMc = 0; this.sMs = 0; this.sSc = 0; this.sSs = 0; this.idx = 0;
      this.dc = 0; this.pow = 0; this.peak = 0;
      this.n = 0; this.recent = []; // 重複の除去
      this.slicers = SLICER_GAINS.map((g, i) => ({ g, p: 0, prevD: 0, tone: 1, hdlc: new HdlcRx((f) => this._got(f, i)) }));
      this.stats = { frames: 0, dup: 0 };
      this.pllGain = opts.pllGain || 0.35;
    }
    _got(f, i) {
      const key = Array.prototype.join.call(f, ',');
      const t = this.n;
      this.recent = this.recent.filter((r) => t - r.t < this.fs * 1.0);
      if (this.recent.some((r) => r.key === key)) { this.stats.dup++; return; }
      this.recent.push({ key, t });
      this.stats.frames++;
      this.onFrame(f, i);
    }
    // 入力: 実数のサンプル(-1〜1)
    process(x) {
      const W = this.W, spb = this.spb, sl = this.slicers;
      for (let k = 0; k < x.length; k++) {
        let v = x[k];
        this.dc += (v - this.dc) * 0.001; v -= this.dc; // 直流を除く
        this.pow += (v * v - this.pow) * 0.005; // 信号の強さ(約25ms)
        if (Math.abs(v) > this.peak) this.peak = Math.abs(v);
        const i = this.idx;
        const cm = Math.cos(this.pm), sm = Math.sin(this.pm), cs = Math.cos(this.ps), ss = Math.sin(this.ps);
        this.pm += this.dm; if (this.pm > 6.283185307179586) this.pm -= 6.283185307179586;
        this.ps += this.ds; if (this.ps > 6.283185307179586) this.ps -= 6.283185307179586;
        const a = v * cm, b = v * sm, c = v * cs, d = v * ss;
        this.sMc += a - this.mc[i]; this.sMs += b - this.ms[i]; this.sSc += c - this.sc[i]; this.sSs += d - this.ss[i];
        this.mc[i] = a; this.ms[i] = b; this.sc[i] = c; this.ss[i] = d;
        if (++this.idx >= W) this.idx = 0;
        const em = this.sMc * this.sMc + this.sMs * this.sMs, es = this.sSc * this.sSc + this.sSs * this.sSs;
        this.n++;
        for (let s = 0; s < sl.length; s++) {
          const z = sl[s], dd = em - z.g * es;
          // クロック再生: トーンが入れ替わる所(符号の変わり目)に合わせて、位相を引っぱる
          z.p += 1 / spb;
          if ((dd > 0) !== (z.prevD > 0)) {
            let e = z.p - 0.5; // 変わり目は、位相0.5に来るのが理想(その半ビット後が、ビットを読む位置)
            e -= Math.round(e);
            z.p -= e * this.pllGain;
          }
          z.prevD = dd;
          if (z.p >= 1) { // ビットを読む
            z.p -= 1;
            const tone = dd > 0 ? 1 : 0;
            z.hdlc.bit(tone === z.tone ? 1 : 0); // NRZI: 変わらなければ1、変われば0
            z.tone = tone;
          }
        }
      }
    }
    // 直近の強さ(0〜1くらい)。チャンネルが使われているかの目安に使う
    level() { return Math.sqrt(this.pow); }
    takePeak() { const p = this.peak; this.peak = 0; return p; }
    stat() { return { frames: this.stats.frames, dup: this.stats.dup, crcBad: this.slicers[0].hdlc.stats.crcBad, abort: this.slicers[0].hdlc.stats.abort }; }
  }

  // ---------- 変調 ----------
  // frame: FCSを除いたAX.25フレーム。戻り値: Float32Array の音声
  function modulate(frame, sampleRate, opts = {}) {
    const txDelayMs = opts.txDelayMs == null ? 300 : opts.txDelayMs;
    const txTailMs = opts.txTailMs == null ? 40 : opts.txTailMs;
    const amp = opts.amplitude == null ? 0.8 : opts.amplitude;
    const bits = [];
    const flag = [0, 1, 1, 1, 1, 1, 1, 0];
    const flagsHead = Math.max(2, Math.ceil(txDelayMs / 1000 * BAUD / 8));
    const flagsTail = Math.max(2, Math.ceil(txTailMs / 1000 * BAUD / 8));
    for (let i = 0; i < flagsHead; i++) for (const b of flag) bits.push(b);
    const body = new Uint8Array(frame.length + 2);
    body.set(frame);
    const fcs = crc16(body, frame.length) ^ 0xffff;
    body[frame.length] = fcs & 0xff; body[frame.length + 1] = (fcs >> 8) & 0xff;
    let ones = 0;
    for (const byte of body) for (let k = 0; k < 8; k++) {
      const b = (byte >> k) & 1; bits.push(b);
      if (b) { if (++ones === 5) { bits.push(0); ones = 0; } } else ones = 0; // 1が5個続いたら0を入れる
    }
    for (let i = 0; i < flagsTail; i++) for (const b of flag) bits.push(b);
    const spb = sampleRate / BAUD, total = Math.ceil(bits.length * spb);
    const out = new Float32Array(total);
    let tone = 1, ph = 0, pos = 0;
    const ramp = Math.max(1, Math.round(sampleRate * 0.002));
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] === 0) tone ^= 1; // NRZI: 0なら、トーンを入れ替える
      const d = 2 * Math.PI * (tone ? MARK : SPACE) / sampleRate;
      const end = Math.min(total, Math.round((i + 1) * spb));
      for (; pos < end; pos++) { out[pos] = Math.sin(ph) * amp; ph += d; if (ph > 6.283185307179586) ph -= 6.283185307179586; }
    }
    for (let i = 0; i < ramp && i < total; i++) { const g = i / ramp; out[i] *= g; out[total - 1 - i] *= g; } // 始めと終わりのプツッという音を防ぐ
    return out;
  }


  // ---------- 9600bps (G3RUH / GMSKに近い FSK + スクランブラ) ----------
  const BAUD96 = 9600;
  // HDLCのビット列 (フラグ・ビット詰め・CRC込み。NRZI・スクランブル前)
  function frameBits(frame, flagsHead, flagsTail) {
    const bits = [], flag = [0, 1, 1, 1, 1, 1, 1, 0];
    for (let i = 0; i < flagsHead; i++) for (const b of flag) bits.push(b);
    const body = new Uint8Array(frame.length + 2); body.set(frame);
    const fcs = crc16(body, frame.length) ^ 0xffff; body[frame.length] = fcs & 0xff; body[frame.length + 1] = (fcs >> 8) & 0xff;
    let ones = 0;
    for (const byte of body) for (let k = 0; k < 8; k++) { const b = (byte >> k) & 1; bits.push(b); if (b) { if (++ones === 5) { bits.push(0); ones = 0; } } else ones = 0; }
    for (let i = 0; i < flagsTail; i++) for (const b of flag) bits.push(b);
    return bits;
  }
  // 9600の変調: HDLC → NRZI → スクランブル(1+x^12+x^17) → ±1 → ガウスフィルター(BT=0.5)
  function modulate9600(frame, sampleRate, opts = {}) {
    const txDelayMs = opts.txDelayMs == null ? 200 : opts.txDelayMs, txTailMs = opts.txTailMs == null ? 20 : opts.txTailMs, amp = opts.amplitude == null ? 0.8 : opts.amplitude;
    const bits = frameBits(frame, Math.max(2, Math.ceil(txDelayMs / 1000 * BAUD96 / 8)), Math.max(2, Math.ceil(txTailMs / 1000 * BAUD96 / 8)));
    const spb = sampleRate / BAUD96, total = Math.ceil(bits.length * spb) + Math.ceil(spb * 3);
    const raw = new Float32Array(total);
    let nrzi = 0, st = 0, pos = 0, lvl = 1;
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] === 0) nrzi ^= 1; // NRZI: 0なら反転
      const x = (nrzi ^ ((st >> 16) & 1) ^ ((st >> 11) & 1)) & 1; st = ((st << 1) | x) & 0x1ffff; // スクランブラ
      lvl = x ? 1 : -1;
      const end = Math.round((i + 1) * spb);
      for (; pos < end; pos++) raw[pos] = lvl;
    }
    for (; pos < total; pos++) raw[pos] = lvl;
    // ガウスフィルター: B = BT × ボーレート
    const B = 0.5 * BAUD96, half = Math.max(2, Math.ceil(1.5 * spb)), taps = new Float64Array(2 * half + 1); let sum = 0;
    for (let k = -half; k <= half; k++) { const t = k / sampleRate; taps[k + half] = Math.exp(-2 * Math.PI * Math.PI * B * B * t * t / Math.LN2); sum += taps[k + half]; }
    for (let k = 0; k < taps.length; k++) taps[k] /= sum;
    const out = new Float32Array(total);
    for (let n = 0; n < total; n++) { let a = 0; for (let k = -half; k <= half; k++) { const j = n + k; a += taps[k + half] * raw[j < 0 ? 0 : j >= total ? total - 1 : j]; } out[n] = a * amp; }
    return out;
  }
  // 9600の復調: ローパス → しきい値の追従 → クロック再生(PLL) → デスクランブル → NRZI → HDLC
  class Demod9600 {
    constructor(sampleRate, onFrame, opts = {}) {
      this.fs = sampleRate; this.onFrame = onFrame; this.spb = sampleRate / BAUD96; this.n = 0;
      // 2次のバターワース(ローパス)
      const fc = Math.min(opts.cutoff || 6200, sampleRate * 0.45), w = 2 * Math.PI * fc / sampleRate, c = Math.cos(w), al = Math.sin(w) / Math.SQRT2, a0 = 1 + al;
      this.b0 = (1 - c) / 2 / a0; this.b1 = (1 - c) / a0; this.b2 = this.b0; this.a1 = -2 * c / a0; this.a2 = (1 - al) / a0; this.z1 = 0; this.z2 = 0;
      this.hi = 0.01; this.lo = -0.01; this.pow = 0; this.peak = 0;
      this.p = 0; this.prevS = 0; this.sampled = false; this.st = 0; this.prevDesc = 0; this.recent = []; this.stats = { frames: 0, dup: 0 };
      this.pllGain = opts.pllGain || 0.3;
      this.hdlc = new HdlcRx((f) => this._got(f));
    }
    _got(f) {
      const key = Array.prototype.join.call(f, ','), t = this.n;
      this.recent = this.recent.filter((r) => t - r.t < this.fs);
      if (this.recent.some((r) => r.key === key)) { this.stats.dup++; return; }
      this.recent.push({ key, t }); this.stats.frames++; this.onFrame(f, 0);
    }
    process(x) {
      for (let k = 0; k < x.length; k++) {
        const v = x[k];
        this.pow += (v * v - this.pow) * 0.005; if (Math.abs(v) > this.peak) this.peak = Math.abs(v);
        const y = this.b0 * v + this.z1; this.z1 = this.b1 * v - this.a1 * y + this.z2; this.z2 = this.b2 * v - this.a2 * y;
        const mid = (this.hi + this.lo) / 2; // 信号の上と下の端を追いかけて、真ん中をしきい値にする
        if (y > this.hi) this.hi = y; else this.hi -= (this.hi - mid) * 0.0006;
        if (y < this.lo) this.lo = y; else this.lo += (mid - this.lo) * 0.0006;
        const s = y - (this.hi + this.lo) / 2; this.n++;
        this.p += 1 / this.spb;
        if ((s > 0) !== (this.prevS > 0)) { // 符号が変わった所 = ビットの境目。変わった時刻を補間して、位相を合わせる
          const f = this.prevS / (this.prevS - s); // 前のサンプルからの割合
          let e = this.p - (1 - f) / this.spb; e -= Math.round(e);
          this.p -= e * this.pllGain;
        }
        this.prevS = s;
        if (this.p >= 0.5 && !this.sampled) { this.sampled = true; this._bit(s > 0 ? 1 : 0); }
        if (this.p >= 1) { this.p -= 1; this.sampled = false; }
        if (this.p < 0) { this.p += 1; }
      }
    }
    _bit(raw) {
      const d = (raw ^ ((this.st >> 16) & 1) ^ ((this.st >> 11) & 1)) & 1; this.st = ((this.st << 1) | raw) & 0x1ffff; // デスクランブル
      this.hdlc.bit(d === this.prevDesc ? 1 : 0); this.prevDesc = d; // NRZI
    }
    level() { return Math.sqrt(this.pow); }
    takePeak() { const p = this.peak; this.peak = 0; return p; }
    stat() { return { frames: this.stats.frames, dup: this.stats.dup, crcBad: this.hdlc.stats.crcBad, abort: this.hdlc.stats.abort }; }
  }

  // ボーレートで選ぶ入口
  const createDemod = (baud, sampleRate, onFrame) => (+baud === 9600 ? new Demod9600(sampleRate, onFrame) : new Demod(sampleRate, onFrame));
  const modulateAny = (baud, frame, sampleRate, opts) => (+baud === 9600 ? modulate9600(frame, sampleRate, opts) : modulate(frame, sampleRate, opts));

  const api = { Demod, Demod9600, HdlcRx, modulate, modulate9600, createDemod, modulateAny, crc16, BAUD, MARK, SPACE, BAUD96 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.IGModem = api;
})(typeof self !== 'undefined' ? self : globalThis);
