// Two radios, one air: Beam in A sends its VFO as a channel, Beam in B receives it.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js', 'air.js', 'apps.js']) require(path.join(WEB, f));
require(path.join(WEB, 'firmware.js'));
const { Radio, KEYS } = globalThis.RadioEmu; const { Flash, parseApp } = globalThis.ExtFlash; const { Air } = globalThis.VirtualAir;
const beam = parseApp(new Uint8Array(Buffer.from(globalThis.BUNDLED_APPS.find((a) => a.name === 'Beam').data, 'base64')));
const logs = [];
function mk(name, vfo) {
  const flash = new Flash(); flash.install(beam);
  const air = new Air();
  const env = { flash, air, timing: 'cycles', vfo, model: 'k5', channels: [], listNames: [], txAllowed: () => true,
                log: (k, t) => logs.push(name + ' ' + k + ': ' + t) };
  const r = new Radio(globalThis.FW, env); r.launch(0); return r;
}
const A = mk('A', { rx: 14550000, txOffset: -60000, power: 3, step: 5, name: 'R2 TEST', modulation: 0, bandwidth: 1, rxCodeType: 1, rxCode: 8, txCodeType: 1, txCode: 8 });
const B = mk('B', { rx: 14480000, power: 2, step: 5, name: '', modulation: 0 });
let sent = null;
A.env.air.fsk = (pkt) => { sent = pkt.words.slice(); B.fskReceive(pkt, pkt.T + 30); };
const origRead = B.bkRead.bind(B), got = [];
B.bkRead = (reg) => { const v = origRead(reg); if (reg === 0x5F) got.push(v); if (reg === 0x02 && v) got.push('irq' + v.toString(16)); return v; };
function key(r, k, ms = 120) { r.key = KEYS[k]; const e = r.T + ms; while (r.T < e) { r.run(e, 1e8); B === r ? null : null; } r.key = 19; }
function both(ms) { const end = Math.max(A.T, B.T) + ms; while (A.T < end || B.T < end) { if (A.T <= B.T) A.run(Math.min(end, A.T + 5), 1e7); else B.run(Math.min(end, B.T + 5), 1e7); } }
both(500);
key(B, 'UP'); both(300); key(B, 'MENU'); both(500);           // B: RX mode, start receiving
key(A, 'MENU'); both(3000);                                    // A: send
const ascii = (lcd) => { let o = ''; for (let y = 40; y < 56; y++) { let l = ''; for (let x = 0; x < 128; x++) l += (lcd[(y >> 3) * 128 + x] >> (y & 7)) & 1 ? '#' : ' '; o += l + '\n'; } return o; };
console.log('A:\n' + ascii(A.lcd)); console.log('B:\n' + ascii(B.lcd));
key(B, 'EXIT'); both(500);
console.log(logs.join('\n')); console.log('sent', sent && sent.map(w=>w.toString(16)).join(' ')); console.log('got ', got.map(w=>typeof w==='string'?w:w.toString(16)).join(' '));
console.log('B channels:', JSON.stringify(B.env.channels));
