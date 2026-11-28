// Two radios in one process: A (APRS TX) transmits, B (APRS RX) receives through the air.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const fs = require('fs'), cp = require('child_process');
const { Radio } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
require(path.join(WEB, 'apps.js'));
const NAMES = { aprsrx: 'APRS RX', aprstx: 'APRS TX', aisrx: 'AIS RX', pocsagrx: 'POCSAG RX' };
const appFile = (n) => new Uint8Array(Buffer.from(globalThis.BUNDLED_APPS.find((a) => a.name === (NAMES[n] || n)).data, 'base64'));
function mk(appName, air) {
  const flash = new Flash(); flash.install(parseApp(appFile(appName)));
  const env = { flash, air, timing: 'cycles', vfo: { rx: 14480000, power: 2 }, model: 'k5', channels: [], listNames: [], txAllowed: () => true, log: (k, t) => console.log(appName, k, t) };
  const r = new Radio(globalThis.FW, env); r.launch(0); return r;
}
const airA = new Air(), airB = new Air();
const msgs = [];
// A's air: same tab id scheme; capture tx states with A's T
airA.tx = (s) => msgs.push(s);
const A = mk('aprstx', airA), B = mk('aprsrx', airB);
const { Remote } = (() => { const m = {}; return m; })();
const sig = airB.add({ kind: 'remote', label: 'A', freq: 14480000, dbm: -60, bw: 1250, remote: null });
sig.remote = new globalThis.VirtualAir.Remote();
let pressed = false;
while (A.T < 6000) {
  if (!pressed && A.T > 1000) { A.key = 10; pressed = true; }
  if (pressed && A.T > 1200) A.key = 19;
  A.run(A.T + 5, 1e6); B.run(A.T, 1e6);
  while (msgs.length) { const s = msgs.shift(); sig.remote.push({ T: s.T + 20, txOn: s.txOn, txHz: s.txHz, dbm: -60 }); }
}
console.log('tx events', sig.remote.events.length, 'first', JSON.stringify(sig.remote.events.slice(0, 3)));
let out = ''; for (let y = 8; y < 40; y += 1) { let l = ''; for (let x = 0; x < 128; x++) l += (B.lcd[(y >> 3) * 128 + x] >> (y & 7)) & 1 ? '#' : ' '; out += l + '\n'; }
console.log(out);
