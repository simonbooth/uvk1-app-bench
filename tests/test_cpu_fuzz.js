// The Thumb interpreter against Unicorn on random instructions (tests/cpu_cases.json from tools/fuzz_gen.py).
const path = require('path');
require(path.join(__dirname, '..', 'web', 'cpu.js'));
const { Memory, Cpu } = globalThis.Thumb;
const cases = require(path.join(__dirname, 'cpu_cases.json'));
let bad = 0, faults = 0; const seen = {};
for (const c of cases) {
  const m = new Memory(); m.map(0x20000000, 0x1000); const d = m.map(0x20001000, 0x1000);
  m.write(0x20000000, new Uint8Array([c.op & 0xFF, c.op >> 8, 0x00, 0xbf]));
  m.write(0x20001000, Uint8Array.from(Buffer.from(c.mem, 'hex')));
  const cpu = new Cpu(m);
  c.regs.forEach((v, i) => cpu.r[i] = v >>> 0);
  cpu.r[13] = 0x20001800; cpu.r[15] = 0x20000000;
  cpu.N = (c.nzcv >> 3) & 1; cpu.Z = (c.nzcv >> 2) & 1; cpu.C = (c.nzcv >> 1) & 1; cpu.V = c.nzcv & 1;
  try { cpu.step(); } catch (e) { faults++; const k = 'F' + (c.op >> 8).toString(16); if (!seen[k]) { seen[k] = 1; console.log('fault', c.op.toString(16), e.message); } continue; }
  const nz = (cpu.N << 3) | (cpu.Z << 2) | (cpu.C << 1) | cpu.V;
  const regsOk = c.out.every((v, i) => (v >>> 0) === cpu.r[i]);
  const memOk = Buffer.from(d.bytes.subarray(0, 0x400)).toString('hex') === c.memo;
  const pcOk = (c.pc >>> 0) === cpu.r[15];
  if (!regsOk || nz !== c.nzcvo || !memOk || !pcOk) {
    bad++;
    const k = (c.op >> 6).toString(16);
    if (!seen[k]) { seen[k] = 1; console.log('MISMATCH op', c.op.toString(16), 'regs', regsOk, 'flags', nz.toString(2), c.nzcvo.toString(2), 'mem', memOk, 'pc', pcOk, cpu.r[15].toString(16), c.pc.toString(16)); }
  }
}
console.log('cases', cases.length, 'mismatches', bad, 'faults', faults);
