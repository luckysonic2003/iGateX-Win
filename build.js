#!/usr/bin/env node
'use strict';
// 単一の実行ファイルを作る: node build.js           (Node 25.5 以上が必要)
//                           node build.js --bundle-only   (1ファイルのJSだけ作る。Node 18+)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = __dirname;
const dist = path.join(dir, 'dist');
fs.mkdirSync(dist, { recursive: true });
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/^#!.*\n/, '');

// 依存モジュールを1ファイルにまとめる（SEA内ではファイルからrequireできないため）
const mods = ['kiss', 'agw', 'ax25', 'symbols', 'aprs', 'igate', 'mailer', 'discord', 'devices', 'dprs', 'ptt'];
let out = "'use strict';\nconst __real = require;\nconst __defs = {};\nconst __cache = {};\n" +
  "function __req(n) {\n  if (__defs[n]) {\n    if (!__cache[n]) { const m = { exports: {} }; __cache[n] = m; __defs[n](m, m.exports, __req); }\n    return __cache[n].exports;\n  }\n  return __real(n);\n}\n";
for (const m of mods) out += `__defs['./${m}'] = function (module, exports, require) {\n${read(m + '.js')}\n};\n`;
out += `(function (module, exports, require) {\n${read('igatex.js')}\n})({ exports: {} }, {}, __req);\n`;
const bundle = path.join(dist, 'igatex-bundle.js');
fs.writeFileSync(bundle, out);
fs.copyFileSync(path.join(dir, 'index.html'), path.join(dist, 'index.html'));
fs.copyFileSync(path.join(dir, 'modem.js'), path.join(dist, 'modem.js'));
console.log('バンドル作成:', bundle);
if (process.argv.includes('--bundle-only')) process.exit(0);

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 25 || (maj === 25 && min < 5)) {
  console.error(`この Node (${process.version}) は --build-sea に未対応です。Node 25.5 以上にするか、node dist/igatex-bundle.js で実行してください。`);
  process.exit(1);
}
const exe = path.join(dist, 'igatex.exe');
fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify({
  main: bundle, output: exe, disableExperimentalSEAWarning: true,
  assets: { 'index.html': path.join(dist, 'index.html'), 'modem.js': path.join(dist, 'modem.js') },
}, null, 2));
let r = spawnSync(process.execPath, ['--build-sea', path.join(dist, 'sea-config.json')], { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status || 1);
console.log('作成しました:', exe);
console.log('実行: ' + exe + '   (起動するとブラウザが開き、設定はホーム配下の iGateX/config.json に保存されます)');
