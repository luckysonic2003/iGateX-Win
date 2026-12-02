'use strict';
// AGWPE (AGW Packet Engine) の TCP プロトコル。AGWTracker / ソフトモデム (Direwolf など) とつなぐ。
// 36バイトのヘッダ: Port(1) 予約(3) DataKind(1) 予約(1) PID(1) 予約(1) CallFrom(10) CallTo(10) DataLen(4, LE) User(4)
// 'k' = 生のAX.25フレームの受信を始める / 'K' = 生のAX.25フレーム (データの先頭に KISS のコマンドバイト 0x00 が付く)
const HDR = 36;

function header(port, kind, len) {
  const b = Buffer.alloc(HDR);
  b[0] = port & 0xff; b[4] = kind.charCodeAt(0);
  b.writeUInt32LE(len >>> 0, 28);
  return b;
}
// 生フレームの受信を始める
function registerRaw() { return header(0, 'k', 0); }
// 送信: 生のAX.25フレームを 'K' で渡す
function encodeTx(ax25, radioPort = 0) {
  const data = Buffer.concat([Buffer.from([0x00]), Buffer.from(ax25)]);
  return Buffer.concat([header(radioPort, 'K', data.length), data]);
}

class Decoder {
  constructor(onFrame) { this.onFrame = onFrame; this.buf = Buffer.alloc(0); }
  // onFrame(kind, port, data)
  push(chunk) {
    this.buf = Buffer.concat([this.buf, Buffer.from(chunk)]);
    while (this.buf.length >= HDR) {
      const len = this.buf.readUInt32LE(28);
      if (len > 65536) { this.buf = Buffer.alloc(0); return; } // 異常なデータは捨てる
      if (this.buf.length < HDR + len) return;
      const kind = String.fromCharCode(this.buf[4]), port = this.buf[0];
      let data = this.buf.subarray(HDR, HDR + len);
      this.buf = this.buf.subarray(HDR + len);
      if (kind === 'K' && data.length > 0 && data[0] === 0x00) data = data.subarray(1); // KISSのコマンドバイトを除く (AX.25の先頭が0x00になることはない)
      try { this.onFrame(kind, port, Buffer.from(data)); } catch { /* ignore */ }
    }
  }
}
module.exports = { registerRaw, encodeTx, Decoder, header, HDR };
