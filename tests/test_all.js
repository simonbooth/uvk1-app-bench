// Every bundled app for 12 s of radio time with key presses: no fault, how much CPU.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js', 'presets.js', 'apps.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const { Radio } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
(async () => {
  const air = new Air(); await air.loadPresets(globalThis.AIR_PRESETS);
  air.add({ kind: 'preset', preset: 'aprs', freq: 14480000, dbm: -88, t0: 500 });
  const flash = new Flash();
  for (const a of globalThis.BUNDLED_APPS) flash.install(parseApp(new Uint8Array(Buffer.from(a.data, 'base64'))));
  const keys = ['MENU', 'DOWN', 'UP', '1', 'STAR', 'F', '2', 'MENU', 'EXIT'];
  const bad = [];
  for (const h of flash.apps()) {
    const logs = [];
    const env = { flash, air, timing: 'cycles', vfo: { rx: 14480000, power: 2 }, model: 'k5', channels: [{ index: 0, freq: 14550000, name: 'A', list: 1 }],
                  listNames: ['2M'], txAllowed: () => true, blTimeoutS: 0, log: (k, t) => logs.push(k + ': ' + t), sensor: () => ({ chip: 30 }) };
    const r = new Radio(globalThis.FW, env);
    r.launch(h.slot);
    const t0 = Date.now(); let ki = 0;
    while (r.T < 12000 && Date.now() - t0 < 20000) {
      const phase = Math.floor(r.T / 700);
      r.key = (r.T % 700) < 120 && phase >= 2 && phase - 2 < keys.length - 1 ? globalThis.RadioEmu.KEYS[keys[phase - 2]] : 19;
      r.run(r.T + 5, 2e5);
      if (r.mode !== 'app' && r.mode !== 'wait') break;
    }
    const wall = Date.now() - t0;
    const note = r.fault ? 'FAULT ' + r.fault.message : r.mode;
    if (r.fault || r.mode === 'error') bad.push(h.name + ': ' + (r.fault ? r.fault.message : r.message));
    console.log(h.name.padEnd(14), note.padEnd(10), ('T ' + (r.T / 1000).toFixed(1)).padEnd(8), (wall + 'ms').padStart(7), [...r.unknown].join(','), logs.filter((l) => /error|handoff|flash/.test(l)).join(' | '));
  }
  console.log('problems:', bad.length ? bad : 'none');
})();
