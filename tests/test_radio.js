// The whole-system radio (k1radio.js) as the page drives it: a firmware image, a flash, the air with a station.
//   node tests/test_radio.js [FIRMWARE.elf|builtin] [seconds] [KEY@ms[:held ms] ...]
// Prints what the page would show: the screen, the LEDs, the squelch, transmissions, the log.
'use strict';
const fs = require('fs'), path = require('path');
const W = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'elf.js', 'firmware.js', 'apps.js', 'flash.js', 'air.js', 'py32.js', 'k1board.js', 'bk4819.js', 'k1radio.js']) require(path.join(W, f));
const { K1Radio } = globalThis.K1Radio, { Flash } = globalThis.ExtFlash, { Air } = globalThis.VirtualAir;

const [fwArg = 'builtin', secArg = '5', ...keyArgs] = process.argv.slice(2);
const fwBytes = fwArg === 'builtin' ? null : new Uint8Array(fs.readFileSync(fwArg));
const fw = !fwBytes ? globalThis.FW : /\.elf$/i.test(fwArg) ? globalThis.FirmwareElf.parseElf(fwBytes) : globalThis.FirmwareElf.parseBin(fwBytes);
const air = new Air();
if (process.env.STATION) {   // e.g. STATION=14652000:-70 : a 1 kHz tone there
  const [f, dbm] = process.env.STATION.split(':').map(Number);
  air.add({ kind: 'tone', hz: 1000, freq: f, dbm: dbm || -70, t0: 0, label: 'test tone' });
}
const log = [], sounds = [];
const env = { flash: new Flash(), air, battery: 7.9, callsign: 'TEST', log: (k, t) => log.push(`${k}: ${t}`), audio: { state: (s) => sounds.push(s) } };
for (const name of (process.env.INSTALL || '').split(',').filter(Boolean)) {   // e.g. INSTALL=Tetris : a bundled app in the flash
  const a = globalThis.BUNDLED_APPS.find((x) => x.name === name);
  env.flash.install(globalThis.ExtFlash.parseApp(new Uint8Array(Buffer.from(a.data, 'base64'))));
}
const radio = new K1Radio(fw, env);
const presses = keyArgs.map((k) => { const [name, rest] = k.split('@'), [at, dur] = rest.split(':').map(Number); return { name, at, dur: dur || 150 }; });   // KEY@ms[:held ms]
const t0 = Date.now();
let sqlMs = 0, ledMs = 0, txMs = 0, redMs = 0;
for (let ms = 0; ms < Number(secArg) * 1000 && radio.mode !== 'error'; ms += 10) {
  for (const p of presses) { if (p.at === ms) radio.press(p.name); if (p.at + p.dur === ms) radio.release(); }
  radio.run(ms + 10, 1e9);
  if (radio.squelchOpen()) sqlMs += 10;
  if (radio.led) ledMs += 10;
  if (radio.tx.carrier) txMs += 10;
  if (radio.ledRed) redMs += 10;
}
const wall = (Date.now() - t0) / 1000;
console.log(`${radio.T.toFixed(0)} ms in ${wall.toFixed(1)} s; mode ${radio.mode}; tuned ${(radio.tuned() / 1e5).toFixed(5)} MHz; squelch open ${sqlMs} ms, green LED ${ledMs} ms; carrier ${txMs} ms, red LED ${redMs} ms; backlight ${radio.backlight}`);
const s = radio.lcd;
for (let y = 0; y < 64; y += 2) {
  let line = '';
  for (let x = 0; x < 128; x++) {
    const a = (s[(y >> 3) * 128 + x] >> (y & 7)) & 1, b = (s[((y + 1) >> 3) * 128 + x] >> ((y + 1) & 7)) & 1;
    line += a && b ? '█' : a ? '▀' : b ? '▄' : ' ';
  }
  console.log('|' + line + '|');
}
console.log('sound states:', sounds.length, sounds.slice(-3).map((x) => JSON.stringify({ T: Math.round(x.T), spk: x.speakerHz, tx: x.txOn, amp: x.audioPath })).join(' '));
console.log(log.slice(-8).join('\n'));
if (radio.fault) console.log(radio.fault);
console.log('not modelled:', [...radio.unknown].join(' ') || 'none');
