const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js', 'presets.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const fs = require('fs'), cp = require('child_process');
const { Radio } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
require(path.join(WEB, 'apps.js'));
const NAMES = { aprsrx: 'APRS RX', aprstx: 'APRS TX', aisrx: 'AIS RX', pocsagrx: 'POCSAG RX' };
function appFile(n) { return new Uint8Array(Buffer.from(globalThis.BUNDLED_APPS.find((a) => a.name === (NAMES[n] || n)).data, 'base64')); }
function ascii(lcd) {
  let out = '';
  for (let y = 0; y < 64; y += 2) { let l = ''; for (let x = 0; x < 128; x++) { const a = (lcd[(y >> 3) * 128 + x] >> (y & 7)) & 1, b = (lcd[((y+1) >> 3) * 128 + x] >> ((y+1) & 7)) & 1; l += a && b ? '█' : a ? '▀' : b ? '▄' : ' '; } out += l + '\n'; }
  return out;
}
(async () => {
  const air = new Air(); await air.loadPresets(globalThis.AIR_PRESETS);
  const name = process.argv[2] || 'aprsrx', preset = process.argv[3] || 'aprs', secs = +(process.argv[4] || 8);
  const p = air.presets[preset];
  air.add({ kind: 'preset', preset, freq: p.freq, dbm: p.dbm, t0: 1000 });
  const flash = new Flash();
  for (const a of [name]) flash.install(parseApp(appFile(a)));
  const logs = [];
  const env = { flash, air, timing: 'cycles', vfo: { rx: p.freq, power: 2 }, model: 'k5', channels: [], listNames: [],
                txAllowed: () => true, blTimeoutS: 0, log: (k, t) => logs.push(k + ': ' + t) };
  const r = new Radio(globalThis.FW, env);
  // MENU (apps), MENU (launch first)
  r.press('MENU'); r.release(); r.press('MENU'); r.release();
  const t0 = Date.now();
  while (r.T < secs * 1000 && (r.mode === 'app' || r.mode === 'wait')) r.run(r.T + 10, 1e6);
  console.log(ascii(r.lcd));
  console.log('mode', r.mode, 'T', r.T.toFixed(0), 'wall', Date.now() - t0, 'ms', 'steps', r.cpu.steps, logs.join(' | '), r.error || '');
})();
