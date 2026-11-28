// KISS TNC on the virtual air: APRS frames it decodes come out of the USB port as KISS.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js', 'presets.js', 'apps.js', 'serial.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const { Radio } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
(async () => {
  const air = new Air(); await air.loadPresets(globalThis.AIR_PRESETS);
  air.add({ kind: 'preset', preset: 'aprs', freq: 14480000, dbm: -88, t0: 500 });
  const flash = new Flash();
  flash.install(parseApp(new Uint8Array(Buffer.from(globalThis.BUNDLED_APPS.find((a) => a.name === 'KISS TNC').data, 'base64'))));
  const serial = new globalThis.UsbSerial.UsbSerial();
  const out = [];
  serial.onAppWrite = (b) => out.push(...b);
  const r = new Radio(globalThis.FW, { flash, air, serial, timing: 'cycles', vfo: { rx: 14480000 }, model: 'k5', channels: [], listNames: [], txAllowed: () => true });
  r.launch(0);
  while (r.T < 7000) r.run(r.T + 10, 1e7);
  // KISS frames: C0 00 <AX.25> C0
  const frames = []; let cur = null;
  for (const b of out) { if (b === 0xC0) { if (cur && cur.length > 1) frames.push(cur); cur = []; } else if (cur) cur.push(b); }
  const call = (f, o) => String.fromCharCode(...f.slice(o, o + 6).map((x) => x >> 1)).trim() + '-' + ((f[o + 6] >> 1) & 15);
  console.log('bytes to host', out.length, 'KISS frames', frames.length);
  for (const f of frames) console.log('  from', call(f, 8), 'to', call(f, 1), 'info:', String.fromCharCode(...f.slice(f.indexOf(0xF0) + 1)).slice(0, 40));
})();
