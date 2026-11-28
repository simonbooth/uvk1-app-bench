// Two radios send Beam packets at the same moment: the third receives neither (collision),
// then one alone gets through. Also: a 10 dB stronger sender wins (FM capture).
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js', 'apps.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const { Radio, KEYS } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
const beam = parseApp(new Uint8Array(Buffer.from(globalThis.BUNDLED_APPS.find((a) => a.name === 'Beam').data, 'base64')));
function trial(gainA, both) {
  const mk = (name, power) => { const flash = new Flash(); flash.install(beam);
    const r = new Radio(globalThis.FW, { flash, air: new Air(), timing: 'cycles', vfo: { rx: 14550000, power, name: name }, model: 'k5',
      channels: [], listNames: [], txAllowed: () => true }); r.name = name; r.launch(0); return r; };
  const A = mk('A', 2), B = mk('B', 2), C = mk('C', 2), all = [A, B, C];
  all.forEach((r) => { r.env.air.fsk = (p) => all.forEach((o) => { if (o !== r) o.fskReceive(r === A ? { ...p, level: p.level + gainA } : p, p.T + 20); }); });   // A nearer: gainA dB stronger
  const run = (ms) => { const end = Math.max(...all.map((r) => r.T)) + ms;
    while (all.some((r) => r.T < end)) { const r = all.reduce((a, b) => (a.T <= b.T ? a : b)); r.run(Math.min(end, r.T + 5), 1e7); } };
  const press = (rs, k) => { rs.forEach((r) => { r.key = KEYS[k]; }); run(120); rs.forEach((r) => { r.key = 19; }); run(200); };
  run(500); press([C], 'UP'); press([C], 'MENU');
  press(both ? [A, B] : [A], 'MENU'); run(3000);
  press([C], 'EXIT'); run(500);
  return C.env.channels.length ? C.env.channels[0].name : 'nothing';
}
console.log('one sender            ->', trial(0, false));
console.log('two at once, equal     ->', trial(0, true));
console.log('two at once, A +6 dB   ->', trial(6, true));
console.log('two at once, A +12 dB  ->', trial(12, true));
