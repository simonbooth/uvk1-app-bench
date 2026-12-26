// Boots a firmware ELF on the whole-system emulator (py32.js + k1board.js) and shows its screen.
//   node tests/test_boot.js FIRMWARE.elf|builtin [seconds] [keys...]     keys: e.g. MENU@3000 (pressed at 3 s, 150 ms)
// Prints the LCD as text, the PC if it seems stuck, and the registers no model has (a hang's first suspects).
'use strict';
const fs = require('fs'), path = require('path');
const W = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'elf.js', 'firmware.js', 'flash.js', 'py32.js', 'k1board.js']) require(path.join(W, f));
const { Py32 } = globalThis.Py32, { K1Board } = globalThis.K1Board;

// The image as the page has it (firmware.js / elf.js): [run address, base64, load address] segments, the
// vector table's address, function symbols.
function image(arg) {
  const fw = arg === 'builtin' ? globalThis.FW : globalThis.FirmwareElf.parseElf(new Uint8Array(fs.readFileSync(arg)));
  return { segs: fw.segments.map(([a, d, p]) => [p === undefined ? a : p, new Uint8Array(Buffer.from(d, 'base64'))]), vtor: fw.vtor || 0x08002800, funcs: fw.funcs };
}
const where = (funcs, a) => { for (const [s, n, name] of funcs) if (a >= s && a < s + n) return `${name}+0x${(a - s).toString(16)}`; return '?'; };

const [elfPath, secArg, ...keyArgs] = process.argv.slice(2);
if (!elfPath) { console.log('usage: node tests/test_boot.js FIRMWARE.elf [seconds] [KEY@ms ...]'); process.exit(1); }
const img = image(elfPath);
const board = new K1Board();
const soc = new Py32(board);
board.attach(soc);
board.factory();
if (process.env.ASSETS) {   // what UV Studio writes after flashing: the assets in zone 0 (0x1CA000)
  const fw = globalThis.FW, pay = new Uint8Array(Buffer.from(fw.fwa, 'base64')), hdr = new DataView(new ArrayBuffer(32));
  const t = new Uint8Array(Buffer.from(fw.segments[0][1], 'base64'));
  hdr.setUint32(0, 0x31415746, true); hdr.setUint16(4, 1, true); hdr.setUint16(6, 32, true); hdr.setUint32(8, pay.length, true);
  hdr.setUint32(12, globalThis.ExtFlash.crc32(pay), true);
  const id = t.subarray(0x0801CED4 - 0x08002000, 0x0801CED4 - 0x08002000 + 16);
  board.flash.set(new Uint8Array(hdr.buffer), 0x1CA000); board.flash.set(id, 0x1CA010); board.flash.set(pay, 0x1CA020);
}
soc.load(img.segs);
soc.factory();
soc.boot(img.vtor);

const seconds = Number(secArg || 3), presses = keyArgs.map((k) => { const [name, at] = k.split('@'); return { name, at: Number(at) }; });
const t0 = Date.now();
let lastPcs = new Map();
try {
  for (let ms = 0; ms < seconds * 1000; ms += 10) {
    for (const p of presses) { if (p.at === ms) board.keys.add(p.name); if (p.at + 150 === ms) board.keys.delete(p.name); }
    soc.run((ms + 10) * 48000);
    if (ms % 500 === 490) { const pc = soc.cpu.r[15]; lastPcs.set(pc, (lastPcs.get(pc) || 0) + 1); }
  }
} catch (e) {
  console.log('FAULT:', e.message, '-', where(img.funcs, soc.cpu.r[15]));
}
const wall = (Date.now() - t0) / 1000;
console.log(`ran ${soc.ms.toFixed(0)} ms of radio time in ${wall.toFixed(1)} s (${(soc.cpu.steps / wall / 1e6).toFixed(1)} M instr/s), pc ${where(img.funcs, soc.cpu.r[15])}, ipsr ${soc.cpu.ipsr}, lcd ${board.lcd.on ? 'on' : 'off'}, backlight ${board.backlight}`);
const s = board.screen;
for (let y = 0; y < 64; y += 2) {
  let line = '';
  for (let x = 0; x < 128; x++) {
    const a = (s[(y >> 3) * 128 + x] >> (y & 7)) & 1, b = (s[((y + 1) >> 3) * 128 + x] >> ((y + 1) & 7)) & 1;
    line += a && b ? '█' : a ? '▀' : b ? '▄' : ' ';
  }
  console.log('|' + line + '|');
}
const unk = [...soc.unknown.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
if (unk.length) console.log('unmodelled registers:', unk.map(([a, n]) => `0x${a.toString(16)}:${n}`).join(' '));
