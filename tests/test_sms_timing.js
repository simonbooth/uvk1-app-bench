// SMS for fun with radio B lagging (throttled) or running in 1 s bursts (catching up).
// SMS for fun between two radios when one lags real time: it needs the app's .app as argument.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const fs = require('fs');
const { Radio, KEYS } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
const sms = parseApp(new Uint8Array(fs.readFileSync(process.argv[2] || (console.error('usage: node tests/test_sms_timing.js SMSforfun.app'), process.exit(2)))));
function scenario(mode) {
  const logs = [];
  const mk = (name, call) => { const flash = new Flash(); flash.install(sms);
    const r = new Radio(globalThis.FW, { flash, air: new Air(), timing: 'cycles', vfo: { rx: 14480000, power: 2 }, model: 'k5', callsign: call,
      channels: [], listNames: [], txAllowed: () => true, log: (k, t) => logs.push(name + ' ' + t) }); r.launch(0); return r; };
  const A = mk('A', 'LZ1AAA'), B = mk('B', 'LZ2BBB');
  let wall = 0;                                     // real time; A follows it, B per the mode
  // packets carry the sender's time; the receiver maps it to its own time line, as air.js does
  const offB = () => B.T - wall, offA = () => A.T - wall;
  A.env.air.fsk = (p) => B.fskReceive(p, p.T - offA() + offB() + 30);
  B.env.air.fsk = (p) => A.fskReceive(p, p.T - offB() + offA() + 30);
  const step = (ms) => { const end = wall + ms; while (wall < end) { wall += 5; A.run(wall, 1e7);
    if (mode === 'realtime') B.run(wall, 1e7);
    else if (mode === 'slow') B.run(B.T + 0.5, 1e7);                    // 10 % of real time
    else if (mode === 'bursts' && Math.floor(wall / 1000) !== Math.floor((wall - 5) / 1000)) B.run(wall + 1000, 1e9);  // 1 s at a time
  } };
  const key = (r, k) => { r.key = KEYS[k]; step(120); r.key = 19; step(200); };
  step(800);
  for (const k of ['1', '4', '5', 'STAR', '5', 'MENU']) key(A, k);
  // B is set up first in every mode (catching up as needed)
  for (const k of ['1', '4', '5', 'STAR', '5', 'MENU']) { B.key = KEYS[k]; B.run(B.T + 120, 1e8); B.key = 19; B.run(B.T + 200, 1e8); }
  step(600); key(A, '2'); step(1300); key(A, 'MENU'); step(9000);
  const rx = logs.filter((l) => /received/.test(l)).map((l) => l[0]).join('');
  console.log(mode.padEnd(9), 'A sent', logs.filter((l) => /^A FSK.*sent/.test(l)).length, 'packets; received:', rx, '| B time', (B.T / 1000).toFixed(1), 's at wall', (wall / 1000).toFixed(1));
  return A;
}
for (const m of ['realtime', 'slow', 'bursts']) scenario(m);
