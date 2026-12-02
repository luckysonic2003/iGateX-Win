'use strict';
// AX.25 UI フレーム <-> オブジェクト / TNC2 文字列

function decodeAddr(buf, off) {
  let call = '';
  for (let i = 0; i < 6; i++) {
    const c = buf[off + i] >> 1;
    if (c !== 0x20) call += String.fromCharCode(c);
  }
  const s = buf[off + 6];
  const ssid = (s >> 1) & 0x0f;
  return { call: ssid ? `${call}-${ssid}` : call, h: !!(s & 0x80), last: !!(s & 1) };
}

function decode(buf) {
  if (buf.length < 16) return null;
  const dest = decodeAddr(buf, 0);
  const src = decodeAddr(buf, 7);
  let off = 14;
  let last = src.last;
  const path = [];
  while (!last) {
    if (off + 7 > buf.length || path.length >= 8) return null;
    const a = decodeAddr(buf, off);
    path.push(a.call + (a.h ? '*' : ''));
    last = a.last;
    off += 7;
  }
  if (off + 2 > buf.length) return null;
  if (buf[off] !== 0x03 || buf[off + 1] !== 0xf0) return null; // UI / no layer3 のみ
  if (!/^[A-Z0-9]{1,6}(-\d{1,2})?$/.test(src.call)) return null;
  return { src: src.call, dest: dest.call, path, info: buf.slice(off + 2).toString('latin1') };
}

function encodeAddr(str, last, flag) {
  let h = false;
  if (str.endsWith('*')) { h = true; str = str.slice(0, -1); }
  const m = /^([A-Za-z0-9]{1,6})(?:-(\d{1,2}))?$/.exec(str);
  if (!m) throw new Error(`invalid callsign: ${str}`);
  const ssid = m[2] ? parseInt(m[2], 10) : 0;
  if (ssid > 15) throw new Error(`invalid ssid: ${str}`);
  const b = Buffer.alloc(7);
  for (let i = 0; i < 6; i++) b[i] = (m[1][i] ? m[1][i].toUpperCase().charCodeAt(0) : 0x20) << 1;
  b[6] = 0x60 | (ssid << 1) | (h || flag ? 0x80 : 0) | (last ? 1 : 0);
  return b;
}

function encode(frame) {
  const parts = [encodeAddr(frame.dest, false, true)];
  const hasPath = frame.path.length > 0;
  parts.push(encodeAddr(frame.src, !hasPath, false));
  frame.path.forEach((p, i) => parts.push(encodeAddr(p, i === frame.path.length - 1, false)));
  parts.push(Buffer.from([0x03, 0xf0]), Buffer.from(frame.info, 'latin1'));
  return Buffer.concat(parts);
}

function toTNC2(f) {
  return `${f.src}>${[f.dest, ...f.path].join(',')}:${f.info}`;
}

function parseTNC2(line) {
  const i = line.indexOf(':');
  if (i < 0) return null;
  const head = line.slice(0, i);
  const info = line.slice(i + 1);
  const g = head.indexOf('>');
  if (g < 1) return null;
  const rest = head.slice(g + 1).split(',');
  const dest = rest.shift();
  if (!dest) return null;
  return { src: head.slice(0, g), dest, path: rest, info };
}

module.exports = { decode, encode, toTNC2, parseTNC2 };
