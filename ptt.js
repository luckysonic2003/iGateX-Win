'use strict';
// PTT（送信の切り替え）: シリアルポートの RTS / DTR 線を、上げ下げする。
//  Windows: PowerShell (.NET の System.IO.Ports)
//  Mac / Linux: perl の ioctl (TIOCMBIS / TIOCMBIC)。追加のインストールは要らない
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_ON_MS = 30000; // PTTがこれ以上続いたら、安全のため、自動で外す

const PS = `param([string]$Port,[string]$Line,[int]$Inv)
$ErrorActionPreference = 'Stop'
try {
  $sp = New-Object System.IO.Ports.SerialPort $Port, 9600, 'None', 8, 'One'
  $sp.Handshake = 'None'; $sp.RtsEnable = $false; $sp.DtrEnable = $false
  $sp.Open()
} catch { [Console]::Out.WriteLine('E ' + $_.Exception.Message); exit 2 }
function Set-Ptt([bool]$on) {
  if ($Inv -eq 1) { $on = -not $on }
  if ($Line -eq 'rts' -or $Line -eq 'both') { $sp.RtsEnable = $on }
  if ($Line -eq 'dtr' -or $Line -eq 'both') { $sp.DtrEnable = $on }
}
Set-Ptt $false
[Console]::Out.WriteLine('OK')
while ($true) {
  $l = [Console]::In.ReadLine()
  if ($l -eq $null) { break }
  $l = $l.Trim()
  if ($l -eq '1') { Set-Ptt $true } elseif ($l -eq '0') { Set-Ptt $false }
  [Console]::Out.WriteLine('A')
}
try { Set-Ptt $false; $sp.Close() } catch { }
`;

const PERL = String.raw`use strict; use Fcntl;
my ($path, $line, $inv) = @ARGV;
my %bit = (rts => 4, dtr => 2, both => 6);
my $m = $bit{$line} || 4;
my ($set, $clr) = $^O eq 'darwin' ? (0x8004746C, 0x8004746B) : (0x5416, 0x5417);
sysopen(F, $path, O_RDWR | O_NONBLOCK | O_NOCTTY) or do { print "E open: $!\n"; exit 2 };
$| = 1;
sub ptt { my $on = shift; $on = !$on if $inv; return ioctl(F, $on ? $set : $clr, pack("L", $m)) ? 1 : 0; }
unless (ptt(0)) { print "E ioctl: $!\n"; exit 2; }
print "OK\n";
while (my $l = <STDIN>) { chomp $l; if ($l eq '1' || $l eq '0') { print "E ioctl: $!\n" unless ptt($l eq '1'); } print "A\n"; }
ptt(0);
`;

function psScript() {
  const p = path.join(os.tmpdir(), 'igatex-ptt.ps1');
  try { if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== PS) fs.writeFileSync(p, PS); } catch { /* ignore */ }
  return p;
}

class Ptt {
  constructor(log) { this.log = log || (() => {}); this.child = null; this.ready = false; this.err = ''; this.on = false; this.timer = null; this.key = ''; }
  // line: 'rts' | 'dtr' | 'both'
  open(port, line = 'rts', invert = false) {
    const key = `${port}|${line}|${invert ? 1 : 0}`;
    if (this.child && this.key === key) return;
    this.close();
    if (!port) return;
    this.key = key; this.ready = false; this.err = '';
    const l = ['rts', 'dtr', 'both'].includes(line) ? line : 'rts';
    let child;
    try {
      child = process.platform === 'win32'
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psScript(), port, l, invert ? '1' : '0'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
        : spawn('perl', ['-e', PERL, port, l, invert ? '1' : '0'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) { this.err = e.message; return; }
    this.child = child;
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('latin1'); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const s = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (s === 'OK') { this.ready = true; this.err = ''; this.log(`PTT用のポートを開きました: ${port} (${l.toUpperCase()}${invert ? ' 反転' : ''})`); }
        else if (s.startsWith('E ')) { this.err = s.slice(2, 120); this.log(`PTT用のポートのエラー: ${this.err}`); }
      }
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { if (this.child === child) { this.err = e.code === 'ENOENT' ? (process.platform === 'win32' ? 'PowerShell が見つかりません' : 'perl が見つかりません') : e.message; this.child = null; this.ready = false; } });
    child.on('close', () => { if (this.child === child) { this.child = null; this.ready = false; this.on = false; if (!this.err) this.err = 'PTT用のポートが閉じました'; } });
  }
  set(on) {
    if (!this.child || !this.ready) throw new Error(this.err ? `PTTを制御できません: ${this.err}` : 'PTT用のポートを開けていません（設定のPTTポートを確かめてください）');
    this.child.stdin.write(on ? '1\n' : '0\n');
    this.on = !!on;
    clearTimeout(this.timer); this.timer = null;
    if (on) { this.timer = setTimeout(() => { try { this.set(false); } catch { /* ignore */ } this.log('PTTが30秒以上続いたため、自動で解除しました'); }, MAX_ON_MS); if (this.timer.unref) this.timer.unref(); }
  }
  close() {
    clearTimeout(this.timer); this.timer = null;
    const c = this.child; this.child = null; this.ready = false; this.on = false; this.key = '';
    if (c) { try { c.stdin.write('0\n'); c.stdin.end(); } catch { /* ignore */ } const k = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 500); if (k.unref) k.unref(); }
  }
  status() { return { open: !!this.child, ready: this.ready, on: this.on, err: this.err }; }
}

module.exports = { Ptt, PS, PERL };
