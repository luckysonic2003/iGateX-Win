'use strict';
// KISS フレーミング（TNC <-> ホスト）
const FEND = 0xc0, FESC = 0xdb, TFEND = 0xdc, TFESC = 0xdd;

function encode(data, port = 0) {
  const out = [FEND, (port & 0x0f) << 4];
  for (const b of data) {
    if (b === FEND) out.push(FESC, TFEND);
    else if (b === FESC) out.push(FESC, TFESC);
    else out.push(b);
  }
  out.push(FEND);
  return Buffer.from(out);
}

// KISS パラメータ設定フレーム (cmd: 1=TXDELAY(10ms単位) 2=永続性 3=スロット時間 4=TXテール 5=全二重)
function param(cmd, value, port = 0) {
  return Buffer.from([FEND, ((port & 0x0f) << 4) | (cmd & 0x0f), value & 0xff, FEND]);
}

class Decoder {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = [];
    this.esc = false;
    this.idleMs = 250; // 終わりのFENDが来なくても、これだけ受信が途切れたらフレームを確定する
    this.idleEmits = 0; // その回数(0より大きければ、無線機が終わりのFENDを付けていない)
    this.timer = null;
  }
  push(chunk) {
    clearTimeout(this.timer); this.timer = null;
    for (const b of chunk) {
      if (b === FEND) {
        if (this.buf.length > 1) this._emit();
        this.buf = [];
        this.esc = false;
        continue;
      }
      if (this.esc) {
        this.esc = false;
        this.buf.push(b === TFEND ? FEND : b === TFESC ? FESC : b);
        continue;
      }
      if (b === FESC) { this.esc = true; continue; }
      this.buf.push(b);
      if (this.buf.length > 2048) this.buf = []; // 異常データ対策
    }
    if (this.buf.length > 1 && !this.esc && this.idleMs > 0) { // 終わりのFENDが来ないまま待たされないように
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.buf.length > 1) { this.idleEmits++; this._emit(); }
        this.buf = []; this.esc = false;
      }, this.idleMs);
      if (this.timer.unref) this.timer.unref();
    }
  }
  stop() { clearTimeout(this.timer); this.timer = null; }
  _emit() {
    const cmd = this.buf[0];
    if ((cmd & 0x0f) !== 0) return; // データフレーム以外は無視
    this.onFrame(Buffer.from(this.buf.slice(1)), cmd >> 4);
  }
}

module.exports = { encode, param, Decoder };
