// ARMv6-M (Cortex-M0+) Thumb interpreter: the instruction set GCC emits for
// -mcpu=cortex-m0plus (16-bit Thumb plus BL, MRS, MSR, DMB, DSB, ISB).
// Memory is a set of little-endian regions; reads of hooked addresses call
// back into the host (ADC, SysTick). Each instruction adds its Cortex-M0+
// cycle count to cpu.cycles (zero-wait RAM; code in flash pays half a wait
// state per instruction, data loads from flash one).
(function (root) {
  'use strict';

  class Region {
    constructor(base, size) {
      this.base = base >>> 0;
      this.size = size;
      this.end = (base + size) >>> 0;
      this.bytes = new Uint8Array(size);
      this.view = new DataView(this.bytes.buffer);
      this.readonly = false;          // CPU stores fault (internal flash, system memory)
      this.io = null;                 // a peripheral: { read(off, size), write(off, size, value) } instead of bytes
    }
  }

  class CpuFault extends Error {
    constructor(msg, pc) {
      super(msg + ' at pc=0x' + (pc >>> 0).toString(16).padStart(8, '0'));
      this.pc = pc;
    }
  }

  class Memory {
    constructor() {
      this.regions = [];
      this.readHooks = [];          // [lo, hi, fn(addr, size)] : fn may rewrite the cell
      this.writeHook = null;        // fn(addr, size) before a CPU store, or null
      this.writeHooks = [];         // [lo, hi, fn(addr, size, value)] after a CPU store (peripherals)
      this.last = null;
    }
    map(base, size) {
      const r = new Region(base, size);
      this.regions.push(r);
      return r;
    }
    // A peripheral's registers: every CPU access goes to io (host bulk reads / writes see the bytes)
    mapIo(base, size, io) {
      const r = this.map(base, size);
      r.io = io;
      return r;
    }
    find(addr) {
      const l = this.last;
      if (l && addr >= l.base && addr < l.end) return l;
      for (const r of this.regions) {
        if (addr >= r.base && addr < r.end) { this.last = r; return r; }
      }
      return null;
    }
    write(addr, data) {               // host-side bulk write (Uint8Array), no hooks
      let i = 0;
      while (i < data.length) {
        const a = (addr + i) >>> 0, r = this.find(a);
        if (!r) throw new CpuFault('host write 0x' + a.toString(16), this.pc);
        const n = Math.min(data.length - i, r.end - a);
        r.bytes.set(data.subarray(i, i + n), a - r.base);
        i += n;
      }
    }
    read(addr, n) {                   // host-side bulk read, no hooks
      const out = new Uint8Array(n);
      let i = 0;
      while (i < n) {
        const a = (addr + i) >>> 0, r = this.find(a);
        if (!r) throw new CpuFault('host read 0x' + a.toString(16), this.pc);
        const k = Math.min(n - i, r.end - a);
        out.set(r.bytes.subarray(a - r.base, a - r.base + k), i);
        i += k;
      }
      return out;
    }
    hook(addr, size) {
      const h = this.readHooks;
      for (let i = 0; i < h.length; i++) {
        if (addr >= h[i][0] && addr <= h[i][1]) h[i][2](addr, size);
      }
    }
    r8(a) {
      a >>>= 0;
      const r = this.find(a);
      if (!r) throw new CpuFault('read8 0x' + a.toString(16), this.pc);
      if (r.io) return r.io.read(a - r.base, 1) & 0xFF;
      if (this.readHooks.length) this.hook(a, 1);
      return r.bytes[a - r.base];
    }
    r16(a) {
      a >>>= 0;
      if (a & 1) throw new CpuFault('unaligned 16-bit read at 0x' + a.toString(16), this.pc);
      const r = this.find(a);
      if (!r) throw new CpuFault('read16 0x' + a.toString(16), this.pc);
      if (r.io) return r.io.read(a - r.base, 2) & 0xFFFF;
      if (this.readHooks.length) this.hook(a, 2);
      return r.view.getUint16(a - r.base, true);
    }
    r32(a) {
      a >>>= 0;
      if (a & 3) throw new CpuFault('unaligned 32-bit read at 0x' + a.toString(16), this.pc);
      const r = this.find(a);
      if (!r) throw new CpuFault('read32 0x' + a.toString(16), this.pc);
      if (r.io) return r.io.read(a - r.base, 4) >>> 0;
      if (this.readHooks.length) this.hook(a, 4);
      return r.view.getUint32(a - r.base, true);
    }
    w8(a, v) {
      a >>>= 0;
      if (this.writeHook) this.writeHook(a, 1);
      const r = this.find(a);
      if (!r) throw new CpuFault('write8 0x' + a.toString(16), this.pc);
      if (r.io) { r.io.write(a - r.base, 1, v & 0xFF); return; }
      if (r.readonly) throw new CpuFault('write to read-only memory at 0x' + a.toString(16), this.pc);
      r.bytes[a - r.base] = v;
      if (this.writeHooks.length && a >= 0x40000000 && a < 0x60000000) this.peripheralWrite(a, 1, v);
    }
    w16(a, v) {
      a >>>= 0;
      if (this.writeHook) this.writeHook(a, 2);
      const r = this.find(a);
      if (a & 1) throw new CpuFault('unaligned 16-bit write at 0x' + a.toString(16), this.pc);
      if (!r) throw new CpuFault('write16 0x' + a.toString(16), this.pc);
      if (r.io) { r.io.write(a - r.base, 2, v & 0xFFFF); return; }
      if (r.readonly) throw new CpuFault('write to read-only memory at 0x' + a.toString(16), this.pc);
      r.view.setUint16(a - r.base, v & 0xFFFF, true);
      if (this.writeHooks.length && a >= 0x40000000 && a < 0x60000000) this.peripheralWrite(a, 2, v);
    }
    w32(a, v) {
      a >>>= 0;
      if (this.writeHook) this.writeHook(a, 4);
      const r = this.find(a);
      if (a & 3) throw new CpuFault('unaligned 32-bit write at 0x' + a.toString(16), this.pc);
      if (!r) throw new CpuFault('write32 0x' + a.toString(16), this.pc);
      if (r.io) { r.io.write(a - r.base, 4, v >>> 0); return; }
      if (r.readonly) throw new CpuFault('write to read-only memory at 0x' + a.toString(16), this.pc);
      r.view.setUint32(a - r.base, v >>> 0, true);
      if (this.writeHooks.length && a >= 0x40000000 && a < 0x60000000) this.peripheralWrite(a, 4, v);
    }
    peripheralWrite(a, size, v) {
      const h = this.writeHooks;
      for (let i = 0; i < h.length; i++) if (a >= h[i][0] && a <= h[i][1]) h[i][2](a, size, v);
    }
    // instruction fetch: no hooks
    fetch16(a) {
      const r = this.find(a);
      if (!r) throw new CpuFault('fetch 0x' + (a >>> 0).toString(16), a);
      return r.view.getUint16(a - r.base, true);
    }
  }

  class Cpu {
    constructor(mem) {
      this.mem = mem;
      this.r = new Uint32Array(16);   // r13 sp, r14 lr, r15 pc (address of the current instruction)
      this.N = 0; this.Z = 0; this.C = 0; this.V = 0;
      this.primask = 0;
      this.steps = 0;
      this.cycles = 0;              // Cortex-M0+ cycles (float: wait states are averaged)
      // Exceptions (a whole-system run, py32.js): the one taken now (IPSR, 0 thread mode), the host told on a
      // return (onReturn(n) - its active-priority stack), WFI asleep till an interrupt (the host skips the time)
      this.ipsr = 0;
      this.onReturn = null;
      this.sleeping = false;
      this.svcTaken = false;        // false: SVC a fault (the app host); true: exception 11
    }

    // Exception entry (ARMv6-M): the frame on the main stack (8-byte aligned, bit 9 of the stacked xPSR if padded),
    // LR = EXC_RETURN, PC = the vector. Between instructions: r[15] is the one to come back to.
    enter(n, vtor) {
      const m = this.mem, R = this.r;
      let sp = R[13];
      const pad = (sp & 4) ? 1 : 0;
      sp = (sp - 32 - pad * 4) >>> 0;
      const xpsr = ((this.N << 31) | (this.Z << 30) | (this.C << 29) | (this.V << 28) | (1 << 24) | (pad << 9) | this.ipsr) >>> 0;
      m.w32(sp, R[0]); m.w32(sp + 4, R[1]); m.w32(sp + 8, R[2]); m.w32(sp + 12, R[3]);
      m.w32(sp + 16, R[12]); m.w32(sp + 20, R[14]); m.w32(sp + 24, R[15]); m.w32(sp + 28, xpsr);
      R[13] = sp;
      R[14] = this.ipsr ? 0xFFFFFFF1 : 0xFFFFFFF9;
      R[15] = m.r32((vtor + 4 * n) >>> 0) & ~1;
      this.ipsr = n;
      this.sleeping = false;
      this.cycles += 15;            // (the M0+'s interrupt latency)
    }

    // A branch to EXC_RETURN: the frame back off the stack
    leave() {
      const m = this.mem, R = this.r, n = this.ipsr;
      let sp = R[13];
      R[0] = m.r32(sp); R[1] = m.r32(sp + 4); R[2] = m.r32(sp + 8); R[3] = m.r32(sp + 12);
      R[12] = m.r32(sp + 16); R[14] = m.r32(sp + 20);
      const pc = m.r32(sp + 24), xpsr = m.r32(sp + 28);
      sp = (sp + 32 + ((xpsr >>> 9) & 1) * 4) >>> 0;
      R[13] = sp;
      this.N = xpsr >>> 31; this.Z = (xpsr >>> 30) & 1; this.C = (xpsr >>> 29) & 1; this.V = (xpsr >>> 28) & 1;
      this.ipsr = xpsr & 0x3F;
      this.cycles += 10;
      if (this.onReturn) this.onReturn(n);
      return pc & ~1;
    }

    setNZ(v) { this.N = v >>> 31; this.Z = (v >>> 0) === 0 ? 1 : 0; }

    add(a, b, carry) {
      a >>>= 0; b >>>= 0;
      const res = a + b + carry;
      const r32 = res >>> 0;
      this.N = r32 >>> 31;
      this.Z = r32 === 0 ? 1 : 0;
      this.C = res > 0xFFFFFFFF ? 1 : 0;
      this.V = ((~(a ^ b) & (a ^ r32)) >>> 31) & 1;
      return r32;
    }
    sub(a, b) { return this.add(a, (~b) >>> 0, 1); }
    sbc(a, b) { return this.add(a, (~b) >>> 0, this.C); }

    cond(c) {
      switch (c) {
        case 0: return this.Z === 1;
        case 1: return this.Z === 0;
        case 2: return this.C === 1;
        case 3: return this.C === 0;
        case 4: return this.N === 1;
        case 5: return this.N === 0;
        case 6: return this.V === 1;
        case 7: return this.V === 0;
        case 8: return this.C === 1 && this.Z === 0;
        case 9: return this.C === 0 || this.Z === 1;
        case 10: return this.N === this.V;
        case 11: return this.N !== this.V;
        case 12: return this.Z === 0 && this.N === this.V;
        case 13: return this.Z === 1 || this.N !== this.V;
        default: return true;
      }
    }

    // Branch-exchange: Thumb only, bit 0 dropped.
    bx(addr) {
      this.r[15] = addr & ~1;
    }

    // Execute one instruction at r[15].
    step() {
      const m = this.mem, R = this.r;
      const pc = R[15];
      m.pc = pc;
      const op = m.fetch16(pc);
      let next = (pc + 2) >>> 0;
      const top = op >>> 11;
      let cyc = pc < 0x20000000 ? 1.5 : 1;      // half a flash wait state per fetch
      this.steps++;

      switch (top) {
        case 0x00: case 0x01: case 0x02: {          // LSL/LSR/ASR imm
          const rd = op & 7, rm = (op >>> 3) & 7, imm = (op >>> 6) & 31;
          let v = R[rm];
          if (top === 0) {
            if (imm) { this.C = (v >>> (32 - imm)) & 1; v = (v << imm) >>> 0; }
          } else if (top === 1) {
            const s = imm || 32;
            this.C = (v >>> (s - 1)) & 1;
            v = s === 32 ? 0 : v >>> s;
          } else {
            const s = imm || 32;
            this.C = ((v | 0) >> (s - 1)) & 1;
            v = s === 32 ? ((v | 0) >> 31) >>> 0 : ((v | 0) >> s) >>> 0;
          }
          R[rd] = v; this.setNZ(v);
          break;
        }
        case 0x03: {                                  // ADD/SUB reg/imm3
          const rd = op & 7, rn = (op >>> 3) & 7, x = (op >>> 6) & 7;
          const b = (op & 0x400) ? x : R[x];
          R[rd] = (op & 0x200) ? this.sub(R[rn], b) : this.add(R[rn], b, 0);
          break;
        }
        case 0x04: { const rd = (op >>> 8) & 7; R[rd] = op & 0xFF; this.setNZ(R[rd]); break; }   // MOVS imm
        case 0x05: { this.sub(R[(op >>> 8) & 7], op & 0xFF); break; }                            // CMP imm
        case 0x06: { const rd = (op >>> 8) & 7; R[rd] = this.add(R[rd], op & 0xFF, 0); break; }  // ADDS imm
        case 0x07: { const rd = (op >>> 8) & 7; R[rd] = this.sub(R[rd], op & 0xFF); break; }     // SUBS imm
        case 0x08: {
          if ((op & 0x0400) === 0) {                  // data processing
            const rd = op & 7, rm = (op >>> 3) & 7, o = (op >>> 6) & 15;
            const a = R[rd], b = R[rm];
            let v;
            switch (o) {
              case 0: v = (a & b) >>> 0; R[rd] = v; this.setNZ(v); break;            // AND
              case 1: v = (a ^ b) >>> 0; R[rd] = v; this.setNZ(v); break;            // EOR
              case 2: {                                                              // LSL reg
                const s = b & 0xFF;
                if (s === 0) v = a;
                else if (s < 32) { this.C = (a >>> (32 - s)) & 1; v = (a << s) >>> 0; }
                else if (s === 32) { this.C = a & 1; v = 0; }
                else { this.C = 0; v = 0; }
                R[rd] = v; this.setNZ(v); break;
              }
              case 3: {                                                              // LSR reg
                const s = b & 0xFF;
                if (s === 0) v = a;
                else if (s < 32) { this.C = (a >>> (s - 1)) & 1; v = a >>> s; }
                else if (s === 32) { this.C = a >>> 31; v = 0; }
                else { this.C = 0; v = 0; }
                R[rd] = v; this.setNZ(v); break;
              }
              case 4: {                                                              // ASR reg
                const s = b & 0xFF;
                if (s === 0) v = a;
                else if (s < 32) { this.C = ((a | 0) >> (s - 1)) & 1; v = ((a | 0) >> s) >>> 0; }
                else { this.C = a >>> 31; v = ((a | 0) >> 31) >>> 0; }
                R[rd] = v; this.setNZ(v); break;
              }
              case 5: R[rd] = this.add(a, b, this.C); break;                         // ADC
              case 6: R[rd] = this.sbc(a, b); break;                                 // SBC
              case 7: {                                                              // ROR
                const s = b & 0xFF;
                if (s === 0) v = a;
                else {
                  const k = s & 31;
                  v = k ? ((a >>> k) | (a << (32 - k))) >>> 0 : a;
                  this.C = v >>> 31;
                }
                R[rd] = v; this.setNZ(v); break;
              }
              case 8: this.setNZ((a & b) >>> 0); break;                              // TST
              case 9: R[rd] = this.sub(0, b); break;                                 // RSBS #0
              case 10: this.sub(a, b); break;                                        // CMP
              case 11: this.add(a, b, 0); break;                                     // CMN
              case 12: v = (a | b) >>> 0; R[rd] = v; this.setNZ(v); break;           // ORR
              case 13: v = Math.imul(a, b) >>> 0; R[rd] = v; this.setNZ(v); break;   // MUL
              case 14: v = (a & ~b) >>> 0; R[rd] = v; this.setNZ(v); break;          // BIC
              case 15: v = (~b) >>> 0; R[rd] = v; this.setNZ(v); break;              // MVN
            }
          } else {                                    // hi-register ops / BX / BLX
            const o = (op >>> 8) & 3;
            const rd = (op & 7) | ((op >>> 4) & 8), rm = (op >>> 3) & 15;
            const val = (n) => n === 15 ? (pc + 4) >>> 0 : R[n];
            if (o === 0) {                             // ADD
              const v = (val(rd) + val(rm)) >>> 0;
              if (rd === 15) { next = v & ~1; cyc += 2; } else R[rd] = v;
            } else if (o === 1) {                      // CMP
              this.sub(val(rd), val(rm));
            } else if (o === 2) {                      // MOV
              const v = val(rm);
              if (rd === 15) { next = v & ~1; cyc += 2; } else R[rd] = v;
            } else {                                   // BX / BLX
              const target = val(rm);
              if (op & 0x80) R[14] = (pc + 2) | 1;
              next = target & ~1;
              cyc += 1;
            }
          }
          break;
        }
        case 0x09: {                                  // LDR literal
          const rd = (op >>> 8) & 7;
          R[rd] = m.r32((((pc + 4) & ~3) + ((op & 0xFF) << 2)) >>> 0);
          cyc += pc < 0x20000000 ? 2 : 1;
          break;
        }
        case 0x0A: case 0x0B: {                       // load/store register offset
          const rd = op & 7, rn = (op >>> 3) & 7, rm = (op >>> 6) & 7;
          const a = (R[rn] + R[rm]) >>> 0;
          cyc += a < 0x20000000 ? 2 : 1;
          switch ((op >>> 9) & 7) {
            case 0: m.w32(a, R[rd]); break;                                  // STR
            case 1: m.w16(a, R[rd]); break;                                  // STRH
            case 2: m.w8(a, R[rd] & 0xFF); break;                            // STRB
            case 3: R[rd] = ((m.r8(a) << 24) >> 24) >>> 0; break;            // LDRSB
            case 4: R[rd] = m.r32(a); break;                                 // LDR
            case 5: R[rd] = m.r16(a); break;                                 // LDRH
            case 6: R[rd] = m.r8(a); break;                                  // LDRB
            case 7: R[rd] = ((m.r16(a) << 16) >> 16) >>> 0; break;           // LDRSH
          }
          break;
        }
        case 0x0C: { const rd = op & 7, rn = (op >>> 3) & 7; m.w32((R[rn] + (((op >>> 6) & 31) << 2)) >>> 0, R[rd]); cyc += 1; break; }
        case 0x0D: { const rd = op & 7, rn = (op >>> 3) & 7; R[rd] = m.r32((R[rn] + (((op >>> 6) & 31) << 2)) >>> 0); cyc += 1; break; }
        case 0x0E: { const rd = op & 7, rn = (op >>> 3) & 7; m.w8((R[rn] + ((op >>> 6) & 31)) >>> 0, R[rd] & 0xFF); cyc += 1; break; }
        case 0x0F: { const rd = op & 7, rn = (op >>> 3) & 7; R[rd] = m.r8((R[rn] + ((op >>> 6) & 31)) >>> 0); cyc += 1; break; }
        case 0x10: { const rd = op & 7, rn = (op >>> 3) & 7; m.w16((R[rn] + (((op >>> 6) & 31) << 1)) >>> 0, R[rd]); cyc += 1; break; }
        case 0x11: { const rd = op & 7, rn = (op >>> 3) & 7; R[rd] = m.r16((R[rn] + (((op >>> 6) & 31) << 1)) >>> 0); cyc += 1; break; }
        case 0x12: { m.w32((R[13] + ((op & 0xFF) << 2)) >>> 0, R[(op >>> 8) & 7]); cyc += 1; break; }   // STR sp
        case 0x13: { R[(op >>> 8) & 7] = m.r32((R[13] + ((op & 0xFF) << 2)) >>> 0); cyc += 1; break; }   // LDR sp
        case 0x14: { R[(op >>> 8) & 7] = ((((pc + 4) & ~3) + ((op & 0xFF) << 2))) >>> 0; break; } // ADR
        case 0x15: { R[(op >>> 8) & 7] = (R[13] + ((op & 0xFF) << 2)) >>> 0; break; }          // ADD rd, sp, #
        case 0x16: case 0x17: {                       // miscellaneous
          const sub = (op >>> 8) & 15;
          if (sub === 0) {                            // ADD/SUB sp, #imm7
            const imm = (op & 0x7F) << 2;
            R[13] = (op & 0x80) ? (R[13] - imm) >>> 0 : (R[13] + imm) >>> 0;
          } else if (sub === 2) {                     // SXTH SXTB UXTH UXTB
            const rd = op & 7, rm = (op >>> 3) & 7, v = R[rm];
            switch ((op >>> 6) & 3) {
              case 0: R[rd] = ((v << 16) >> 16) >>> 0; break;
              case 1: R[rd] = ((v << 24) >> 24) >>> 0; break;
              case 2: R[rd] = v & 0xFFFF; break;
              case 3: R[rd] = v & 0xFF; break;
            }
          } else if (sub === 4 || sub === 5) {        // PUSH
            let sp = R[13];
            const list = op & 0xFF, lr = op & 0x100;
            let n = lr ? 1 : 0;
            for (let i = 0; i < 8; i++) if (list & (1 << i)) n++;
            sp = (sp - 4 * n) >>> 0;
            R[13] = sp;
            cyc += n;
            let a = sp;
            for (let i = 0; i < 8; i++) if (list & (1 << i)) { m.w32(a, R[i]); a += 4; }
            if (lr) m.w32(a, R[14]);
          } else if (sub === 6) {                     // CPS
            this.primask = (op & 0x10) ? 1 : 0;
            if (!this.primask) this.brk = true;       // (a whole-system run: a pending interrupt taken now)
          } else if (sub === 10) {                    // REV REV16 REVSH
            const rd = op & 7, v = R[(op >>> 3) & 7];
            switch ((op >>> 6) & 3) {
              case 0: R[rd] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; break;
              case 1: R[rd] = (((v & 0x00FF00FF) << 8) | ((v >>> 8) & 0x00FF00FF)) >>> 0; break;
              case 3: R[rd] = ((((v & 0xFF) << 24) >> 16) | ((v >>> 8) & 0xFF)) >>> 0; break;
              default: throw new CpuFault('undefined 0x' + op.toString(16), pc);
            }
          } else if (sub === 12 || sub === 13) {      // POP
            let a = R[13];
            const list = op & 0xFF;
            for (let i = 0; i < 8; i++) if (list & (1 << i)) { R[i] = m.r32(a); a += 4; cyc += 1; }
            if (op & 0x100) { next = m.r32(a) & ~1; a += 4; cyc += 3; }
            R[13] = a >>> 0;
          } else if (sub === 14) {                    // BKPT
            throw new CpuFault('BKPT #' + (op & 0xFF), pc);
          } else if (sub === 15) {                    // hints: NOP, YIELD, WFE, WFI, SEV
            this.hint = (op >>> 4) & 15;
            if (this.hint === 3 && this.svcTaken) this.sleeping = true;   // WFI (a whole-system run)
          } else {
            throw new CpuFault('undefined 0x' + op.toString(16), pc);
          }
          break;
        }
        case 0x18: {                                  // STMIA rn!
          const rn = (op >>> 8) & 7;
          let a = R[rn];
          for (let i = 0; i < 8; i++) if (op & (1 << i)) { m.w32(a, R[i]); a = (a + 4) >>> 0; cyc += 1; }
          R[rn] = a;
          break;
        }
        case 0x19: {                                  // LDMIA rn!
          const rn = (op >>> 8) & 7;
          let a = R[rn];
          for (let i = 0; i < 8; i++) if (op & (1 << i)) { R[i] = m.r32(a); a = (a + 4) >>> 0; cyc += 1; }
          if (!(op & (1 << rn))) R[rn] = a;
          break;
        }
        case 0x1A: case 0x1B: {                       // B<cond>, UDF, SVC
          const c = (op >>> 8) & 15;
          if (c === 15) {
            if (!this.svcTaken) throw new CpuFault('SVC #' + (op & 0xFF), pc);
            this.svcPending = true;                   // (taken by the host after this instruction)
            break;
          }
          if (c === 14) throw new CpuFault('UDF #' + (op & 0xFF), pc);
          if (this.cond(c)) { next = (pc + 4 + (((op & 0xFF) << 24) >> 23)) >>> 0; cyc += 1; }
          break;
        }
        case 0x1C: {                                  // B
          next = (pc + 4 + (((op & 0x7FF) << 21) >> 20)) >>> 0;
          cyc += 1;
          break;
        }
        case 0x1E: {                                  // 32-bit: BL, MSR, MRS, barriers
          const op2 = m.fetch16((pc + 2) >>> 0);
          next = (pc + 4) >>> 0;
          if ((op2 & 0xD000) === 0xD000) {            // BL
            const s = (op >>> 10) & 1;
            const j1 = (op2 >>> 13) & 1, j2 = (op2 >>> 11) & 1;
            const i1 = (~(j1 ^ s)) & 1, i2 = (~(j2 ^ s)) & 1;
            let off = (s << 24) | (i1 << 23) | (i2 << 22) | ((op & 0x3FF) << 12) | ((op2 & 0x7FF) << 1);
            off = (off << 7) >> 7;
            R[14] = (pc + 4) | 1;
            next = (pc + 4 + off) >>> 0;
            cyc += 2;
          } else if ((op & 0xFFF0) === 0xF380 && (op2 & 0xFF00) === 0x8800) {    // MSR
            const sysm = op2 & 0xFF, v = R[op & 15];
            if (sysm === 8 || sysm === 9) R[13] = v & ~3;
            else if (sysm === 16) { this.primask = v & 1; if (!this.primask) this.brk = true; }
          } else if (op === 0xF3EF && (op2 & 0xF000) === 0x8000) {               // MRS
            const rd = (op2 >>> 8) & 15, sysm = op2 & 0xFF;
            let v = 0;
            if (sysm === 8 || sysm === 9) v = R[13];
            else if (sysm === 16) v = this.primask;
            else if (sysm <= 7) v = ((sysm & 4 ? 0 : (this.N << 31) | (this.Z << 30) | (this.C << 29) | (this.V << 28)) |
                                     (sysm & 1 ? this.ipsr : 0)) >>> 0;
            R[rd] = v;
          } else if (op === 0xF3BF && (op2 & 0xFF00) === 0x8F00) {               // DSB DMB ISB
            /* barriers: nothing to do */
          } else {
            throw new CpuFault('undefined 32-bit 0x' + op.toString(16) + ' 0x' + op2.toString(16), pc);
          }
          break;
        }
        default:
          throw new CpuFault('undefined 0x' + op.toString(16), pc);
      }
      if ((next >>> 0) >= 0xFFFFFFF0 && this.ipsr) next = this.leave();   // (next: `& ~1` makes it signed)   // EXC_RETURN (bx lr, pop {pc} in a handler)
      R[15] = next;
      this.cycles += cyc;
    }
  }

  root.Thumb = { Memory, Cpu, CpuFault };
})(typeof globalThis !== 'undefined' ? globalThis : this);
