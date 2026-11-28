// SMS for fun (github.com/tazepic/SMS-for-fun) between two radios on 145.500 MHz.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const fs = require('fs');
const { Radio, KEYS } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
const sms = parseApp(new Uint8Array(fs.readFileSync(process.argv[2] || (console.error('usage: node tests/test_sms.js path/to/SMSforfun.app (github.com/tazepic/SMS-for-fun)'), process.exit(2)))));
const logs = [];
function mk(name, call) {
  const flash = new Flash(); flash.install(sms);
  const env = { flash, air: new Air(), timing: 'cycles', vfo: { rx: 14480000, power: 2, modulation: 0, bandwidth: 1 }, model: 'k5', callsign: call,
                channels: [], listNames: [], txAllowed: () => true, log: (k, t) => logs.push(name + ' ' + k + ': ' + t) };
  const r = new Radio(globalThis.FW, env); r.launch(0); r.name = name; return r;
}
const A = mk('A', 'LZ1AAA'), B = mk('B', 'LZ2BBB');
A.env.air.fsk = (p) => B.fskReceive(p, p.T + 30);
B.env.air.fsk = (p) => A.fskReceive(p, p.T + 30);
function both(ms) { const end = Math.max(A.T, B.T) + ms; while (A.T < end || B.T < end) { if (A.T <= B.T) A.run(Math.min(end, A.T + 5), 1e7); else B.run(Math.min(end, B.T + 5), 1e7); } }
function key(r, k, ms = 100) { r.key = KEYS[k]; both(ms); r.key = 19; both(150); }
const ascii = (lcd) => { let o = ''; for (let y = 0; y < 64; y += 2) { let l = ''; for (let x = 0; x < 128; x++) { const a = (lcd[(y >> 3) * 128 + x] >> (y & 7)) & 1, b = (lcd[((y + 1) >> 3) * 128 + x] >> ((y + 1) & 7)) & 1; l += a && b ? '█' : a ? '▀' : b ? '▄' : ' '; } o += l.trimEnd() + '\n'; } return o; };
both(800);
for (const r of [A, B]) { for (const k of ['1', '4', '5', 'STAR', '5', 'MENU']) key(r, k); }
both(500);
for (const k of ['4', '4', '0', '2']) key(A, k, 80);   // "HI" ... multi-tap: 4,4 = H ; then wait; 0 space
both(1200);
key(A, 'MENU');
both(4000);
console.log(logs.join('\n'));
console.log('A:\n' + ascii(A.lcd)); console.log('B:\n' + ascii(B.lcd));
