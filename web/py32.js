// The PY32F071 (the UV-K1's MCU) as the firmware sees it: its memory, the Cortex-M0+'s system control space (NVIC,
// SysTick, SCB), and the peripherals a radio firmware drives - RCC, FLASH, GPIO A/B/C/F, the timers, DMA1, SPI1/2,
// ADC1, CRC, USART1, USB (present, never connected). A board (k1board.js) is wired to its pins and buses:
//   board.gpio(port, odr, before)      an output changed ('A' 'B' 'C' 'F', the port's ODR as driven)
//   board.input(port)                  { mask, value }: the pins something outside drives (else pulled / floating)
//   board.spi(n, byte)                 a byte out on SPI n (1 or 2): the byte back
//   board.adc(channel)                 a conversion, 0-4095
//   board.pwm(port, pin, duty)         a pin toggled by DMA from a table (a software PWM): its duty, 0-1
//   board.uart(byte)                   USART1 sent a byte
// Time is the CPU's cycles (48 MHz); a timer or SysTick event is scheduled on them, not polled.
(function (root) {
  'use strict';
  const { Memory, Cpu, CpuFault } = root.Thumb;

  const HZ = 48000000;
  const FLASH = 0x08000000, FLASH_SZ = 0x20000, SRAM = 0x20000000, SRAM_SZ = 0x4000;
  const SYS = 0x1FFF0000, SYS_SZ = 0x4000;   // system memory: the bootloader ROM, UID 0x1FFF3000, factory cal
  const IRQ_BASE = 16;                       // exception number of IRQ 0
  const EXC_SVC = 11, EXC_PENDSV = 14, EXC_SYSTICK = 15;

  // A block of 32-bit registers: plain storage unless the peripheral says otherwise
  class Regs {
    constructor(n) { this.r = new Uint32Array(n); }
    get(off) { return this.r[off >> 2]; }
    set(off, v) { this.r[off >> 2] = v >>> 0; }
  }
  // Sub-word access to a 32-bit register model
  function subRead(word, off, size) { const sh = (off & 3) * 8; return size === 4 ? word : (word >>> sh) & (size === 2 ? 0xFFFF : 0xFF); }
  function subWrite(word, off, size, v) {
    if (size === 4) return v >>> 0;
    const sh = (off & 3) * 8, m = (size === 2 ? 0xFFFF : 0xFF) << sh;
    return ((word & ~m) | ((v << sh) & m)) >>> 0;
  }
  // A peripheral from word-level handlers: read(off) / write(off, v), both word-aligned
  function io(read, write) {
    return {
      read: (off, size) => subRead(read(off & ~3), off, size),
      write: (off, size, v) => write(off & ~3, size === 4 ? v >>> 0 : subWrite(read(off & ~3), off, size, v)),
    };
  }

  class Py32 {
    constructor(board) {
      this.board = board;
      const m = this.mem = new Memory();
      this.flash = m.map(FLASH, FLASH_SZ);
      this.sram = m.map(SRAM, SRAM_SZ);
      this.sys = m.map(SYS, SYS_SZ);
      this.sys.readonly = true;
      this.cpu = new Cpu(m);
      this.cpu.svcTaken = true;
      this.cpu.onReturn = () => { this.active.pop(); this.cpu.brk = true; };
      this.events = [];             // [{ at (cycles), fn }] - the timers' and SysTick's next events
      this.unknown = new Map();     // a register no model has: 'addr' -> accesses (a hang's first suspect)
      this.reset();
      this.mapPeripherals();
    }

    // ---- the firmware ----
    // segments: [[load address, Uint8Array]] - flash at its load addresses (.data's too: the startup copies it)
    load(segments) {
      this.flash.bytes.fill(0xFF);
      for (const [a, d] of segments) {
        if (a >= FLASH && a + d.length <= FLASH + FLASH_SZ) this.flash.bytes.set(d, a - FLASH);
      }
      this.flash.readonly = true;
    }
    // The factory data in system memory: the UID, the temperature sensor's calibration, the flash size
    factory(uid) {
      const b = this.sys.bytes, v = this.sys.view;
      b.fill(0xFF);
      b.set(uid || new Uint8Array(16), 0x3000);
      v.setUint32(0x3228, 938, true);        // (a measured PY32F071's: 25 C / 85 C)
      v.setUint32(0x3230, 1126, true);
      v.setUint16(0x31FC, 128, true);        // KB of flash
    }
    // Power-on: from the application's vector table (the bootloader below it not emulated: it leaves the clock at
    // 48 MHz and jumps here)
    boot(vtor) {
      const cpu = this.cpu;
      this.reset();
      this.vtor = vtor;
      cpu.r.fill(0);
      cpu.r[13] = this.mem.r32(vtor) & ~3;
      cpu.r[14] = 0xFFFFFFFF;
      cpu.r[15] = this.mem.r32(vtor + 4) & ~1;
      cpu.ipsr = 0; cpu.primask = 0; cpu.sleeping = false;
      this.sram.bytes.fill(0);
    }
    reset() {
      this.cpu.cycles = 0;
      this.events.length = 0;
      this.active = [];             // the priorities of the exceptions being handled (nested)
      this.pending = new Set();     // exception numbers pending
      this.nvicEnabled = 0;
      this.nvicPri = new Uint8Array(32);
      this.shpr = new Uint8Array(16); // system handlers' priorities (SVC, PendSV, SysTick)
      this.resetRequested = false;
    }

    // ---- running ----
    get ms() { return this.cpu.cycles / (HZ / 1000); }
    schedule(at, fn) {
      const ev = { at, fn };
      const e = this.events;
      let i = e.length;
      while (i > 0 && e[i - 1].at > at) i--;
      e.splice(i, 0, ev);
      this.cpu.brk = true;
      return ev;
    }
    cancel(ev) { const i = this.events.indexOf(ev); if (i >= 0) this.events.splice(i, 1); }

    // Run up to `until` cycles (or a fault: thrown)
    run(until) {
      const cpu = this.cpu, ev = this.events;
      while (cpu.cycles < until) {
        while (ev.length && ev[0].at <= cpu.cycles) ev.shift().fn();
        this.takeInterrupt();
        if (this.resetRequested) { this.resetRequested = false; this.onReset ? this.onReset() : this.boot(this.vtor); }
        const stop = Math.min(until, ev.length ? ev[0].at : until);
        if (cpu.sleeping) { cpu.cycles = Math.max(cpu.cycles, stop); continue; }
        cpu.brk = false;
        while (cpu.cycles < stop && !cpu.brk) cpu.step();
        if (cpu.svcPending) { cpu.svcPending = false; this.pending.add(EXC_SVC); }
      }
    }

    // ---- exceptions ----
    priorityOf(n) {
      if (n >= IRQ_BASE) return this.nvicPri[n - IRQ_BASE] >> 6;
      if (n === EXC_SVC || n === EXC_PENDSV || n === EXC_SYSTICK) return this.shpr[n] >> 6;
      return -1;
    }
    pend(n) { this.pending.add(n); this.cpu.brk = true; }
    irq(line) { this.pend(IRQ_BASE + line); }
    takeInterrupt() {
      const cpu = this.cpu;
      if (!this.pending.size || cpu.primask) {
        if (this.pending.size && cpu.sleeping) cpu.sleeping = false;   // (WFI wakes with PRIMASK set too)
        return;
      }
      const cur = this.active.length ? this.active[this.active.length - 1] : 4;
      let best = -1, bestPri = 4;
      for (const n of this.pending) {
        if (n >= IRQ_BASE && !(this.nvicEnabled & (1 << (n - IRQ_BASE)))) continue;
        const p = this.priorityOf(n);
        if (p < bestPri || (p === bestPri && n < best)) { best = n; bestPri = p; }
      }
      if (best < 0 || bestPri >= cur) return;
      this.pending.delete(best);
      this.active.push(bestPri);
      cpu.enter(best, this.vtor);
    }

    // ---- the peripherals' map ----
    mapPeripherals() {
      const m = this.mem;
      const note = (base) => io((off) => { this.touch(base + off); return 0; }, (off) => { this.touch(base + off); });
      // unmodelled blocks: read 0, writes dropped, each register noted
      m.mapIo(0x40000000, 0x10000, note(0x40000000));
      m.mapIo(0x40010000, 0x10000, note(0x40010000));
      m.mapIo(0x40020000, 0x4000, note(0x40020000));
      m.mapIo(0x50000000, 0x2000, note(0x50000000));
      // (Memory.find takes the first region that holds an address: the models below are put in front)
      const front = (base, size, dev) => { const r = m.mapIo(base, size, dev); m.regions.splice(m.regions.indexOf(r), 1); m.regions.unshift(r); };
      front(0xE000E000, 0x1000, this.scs());
      front(0x40021000, 0x400, this.rcc());
      front(0x40022000, 0x400, this.plain(0x40022000, 0x400, { 0x10: 0 }));   // FLASH: never busy
      front(0x40007000, 0x400, this.plain(0x40007000, 0x400));               // PWR
      const dac = new Regs(0x100);                                             // DAC1: the value written goes to the board
      front(0x40007400, 0x400, io((off) => dac.get(off), (off, v) => { dac.set(off, v); if (off === 0x08 && this.board.dac) this.board.dac(v & 0xFFF); }));
      this.syscfgRegs = new Regs(16);
      front(0x40010000, 0x40, io((off) => this.syscfgRegs.get(off), (off, v) => this.syscfgRegs.set(off, v)));
      front(0x40015800, 0x400, this.plain(0x40015800, 0x400));               // DBGMCU
      front(0x40003000, 0x400, this.plain(0x40003000, 0x400));               // IWDG
      front(0x40021800, 0x400, this.plain(0x40021800, 0x400));               // EXTI
      for (const [p, base] of [['A', 0x50000000], ['B', 0x50000400], ['C', 0x50000800], ['F', 0x50001400]]) front(base, 0x400, this.gpio(p));
      this.timers = {};
      for (const [name, base, line] of [['TIM1', 0x40012C00, 13], ['TIM2', 0x40000000, 15], ['TIM3', 0x40000400, 16],
        ['TIM6', 0x40001000, 17], ['TIM7', 0x40001400, 18], ['TIM14', 0x40002000, 19], ['TIM15', 0x40014000, 20],
        ['TIM16', 0x40014400, 21], ['TIM17', 0x40014800, 22]]) front(base, 0x400, this.timer(name, line));
      front(0x40020000, 0x400, this.dma());
      this.spis = {};
      front(0x40013000, 0x400, this.spiDev(1));
      front(0x40003800, 0x400, this.spiDev(2));
      front(0x40012400, 0x400, this.adc());
      front(0x40023000, 0x400, this.crc());
      front(0x40013800, 0x400, this.usart());
      front(0x40005C00, 0x400, this.plain(0x40005C00, 0x400));               // USB: registers, no host ever
      front(0x40006000, 0x400, this.plain(0x40006000, 0x400));               // USB packet memory
      m.last = null;
    }
    touch(addr) { this.unknown.set(addr, (this.unknown.get(addr) || 0) + 1); }
    plain(base, size, fixed) {
      const regs = new Regs(size >> 2);
      return io((off) => (fixed && off in fixed ? fixed[off] : regs.get(off)), (off, v) => regs.set(off, v));
    }

    // ---- SCS: SysTick, NVIC, SCB ----
    scs() {
      const st = this.systick = { csr: 0, rvr: 0, start: 0, ev: null, flag: false };
      const reload = () => st.rvr + 1;
      const arm = () => {
        if (st.ev) this.cancel(st.ev);
        st.ev = null;
        if (!(st.csr & 1) || !st.rvr) return;
        const at = st.start + Math.ceil((this.cpu.cycles - st.start + 1) / reload()) * reload();
        st.ev = this.schedule(at, () => { st.ev = null; st.flag = true; if (st.csr & 2) this.pend(EXC_SYSTICK); arm(); });
      };
      const cvr = () => (st.csr & 1) && st.rvr ? st.rvr - Math.floor(this.cpu.cycles - st.start) % reload() : 0;
      return io((off) => {
        switch (off) {
          case 0x010: { const v = st.csr | (st.flag ? 0x10000 : 0); st.flag = false; return v | 4; }   // (clock: the core's)
          case 0x014: return st.rvr;
          case 0x018: return cvr();
          case 0x01C: return 0;
          case 0x100: return this.nvicEnabled;
          case 0x180: return this.nvicEnabled;
          case 0x200: case 0x280: { let v = 0; for (const n of this.pending) if (n >= IRQ_BASE) v |= 1 << (n - IRQ_BASE); return v >>> 0; }
          case 0xD00: return 0x410CC601;                                  // CPUID: Cortex-M0+
          case 0xD04: return (this.pending.has(EXC_SYSTICK) ? 1 << 26 : 0) | (this.pending.has(EXC_PENDSV) ? 1 << 28 : 0) | this.cpu.ipsr;
          case 0xD08: return this.vtor;
          case 0xD0C: return 0xFA050000;
          case 0xD1C: return this.shpr[EXC_SVC] << 24;
          case 0xD20: return (this.shpr[EXC_PENDSV] << 16) | (this.shpr[EXC_SYSTICK] << 24);
          default:
            if (off >= 0x400 && off < 0x420) { const i = off - 0x400; return this.nvicPri[i] | this.nvicPri[i + 1] << 8 | this.nvicPri[i + 2] << 16 | this.nvicPri[i + 3] << 24; }
            this.touch(0xE000E000 + off);
            return 0;
        }
      }, (off, v) => {
        switch (off) {
          case 0x010: st.csr = v & 7; st.start = this.cpu.cycles; arm(); return;
          case 0x014: st.rvr = v & 0xFFFFFF; arm(); return;
          case 0x018: st.start = this.cpu.cycles; st.flag = false; arm(); return;   // (a write: the count from RVR again)
          case 0x100: this.nvicEnabled = (this.nvicEnabled | v) >>> 0; this.cpu.brk = true; return;
          case 0x180: this.nvicEnabled = (this.nvicEnabled & ~v) >>> 0; return;
          case 0x200: for (let i = 0; i < 32; i++) if (v & (1 << i)) this.pend(IRQ_BASE + i); return;
          case 0x280: for (let i = 0; i < 32; i++) if (v & (1 << i)) this.pending.delete(IRQ_BASE + i); return;
          case 0xD04:
            if (v & (1 << 26)) this.pend(EXC_SYSTICK);
            if (v & (1 << 25)) this.pending.delete(EXC_SYSTICK);
            if (v & (1 << 28)) this.pend(EXC_PENDSV);
            if (v & (1 << 27)) this.pending.delete(EXC_PENDSV);
            return;
          case 0xD08: this.vtor = v & ~0x7F; return;
          case 0xD0C: if ((v >>> 16) === 0x05FA && (v & 4)) { this.resetRequested = true; this.cpu.brk = true; } return;
          case 0xD1C: this.shpr[EXC_SVC] = v >>> 24; return;
          case 0xD20: this.shpr[EXC_PENDSV] = (v >>> 16) & 0xFF; this.shpr[EXC_SYSTICK] = v >>> 24; return;
          default:
            if (off >= 0x400 && off < 0x420) { const i = off - 0x400; for (let k = 0; k < 4; k++) this.nvicPri[i + k] = (v >>> (8 * k)) & 0xFF; return; }
            this.touch(0xE000E000 + off);
        }
      });
    }

    // ---- RCC: every clock already up (the bootloader's), its ready bits following what is asked ----
    rcc() {
      const regs = new Regs(0x100);
      regs.set(0x00, 0x03030500);    // HSI on + ready, PLL on + ready (48 MHz)
      regs.set(0x08, 0x00000012);    // SW = PLL, SWS = PLL
      return io((off) => {
        const v = regs.get(off);
        if (off === 0x00) return v | ((v & (1 << 8)) ? 1 << 10 : 0) | ((v & (1 << 16)) ? 1 << 17 : 0) | ((v & (1 << 24)) ? 1 << 25 : 0);
        if (off === 0x08) return (v & ~0x38) | ((v & 7) << 3);
        if (off === 0x60) return v | 2;   // LSI ready
        return v;
      }, (off, v) => regs.set(off, v));
    }

    // ---- GPIO ----
    gpio(port) {
      const regs = new Regs(16);
      const g = { regs, pwm: new Map() };
      (this.ports = this.ports || {})[port] = g;
      if (port === 'A') regs.set(0x00, 0xEBFFFFFF);   // reset modes: analog, but PA13/PA14 (SWD)
      else regs.set(0x00, 0xFFFFFFFF);
      const odrWrite = (v) => {
        const before = regs.get(0x14);
        v &= 0xFFFF;
        if (v === before) return;
        regs.set(0x14, v);
        this.board.gpio(port, v, before);
      };
      g.bsrr = (v) => odrWrite((regs.get(0x14) | (v & 0xFFFF)) & ~(v >>> 16));
      return io((off) => {
        if (off === 0x10) return this.idr(port);
        if (off === 0x18 || off === 0x28) return 0;
        return regs.get(off);
      }, (off, v) => {
        if (off === 0x14) return odrWrite(v);
        if (off === 0x18) return g.bsrr(v);
        if (off === 0x28) return odrWrite(regs.get(0x14) & ~(v & 0xFFFF));
        if (off === 0x10) return;
        regs.set(off, v);
        if (off === 0x00 && this.board.mode) this.board.mode(port, v);
      });
    }
    // A port's inputs: an output pin reads what it drives; an input what the board drives, else its pull
    idr(port) {
      const r = this.ports[port].regs, moder = r.get(0x00), pupdr = r.get(0x0C), odr = r.get(0x14);
      const ext = this.board.input(port);
      let v = 0;
      for (let i = 0; i < 16; i++) {
        const mode = (moder >>> (2 * i)) & 3, bit = 1 << i;
        let level;
        if (mode === 1) level = odr & bit;
        else if (ext.mask & bit) level = ext.value & bit;
        else level = ((pupdr >>> (2 * i)) & 3) === 1 ? bit : 0;
        v |= level;
      }
      return v;
    }
    pinMode(port, pin) { return (this.ports[port].regs.get(0x00) >>> (2 * pin)) & 3; }
    odr(port) { return this.ports[port].regs.get(0x14); }

    // ---- timers (up-counting, the update event: its interrupt and its DMA request) ----
    timer(name, line) {
      const regs = new Regs(0x20);
      regs.set(0x2C, 0xFFFF);
      const t = this.timers[name] = { name, line, regs, start: 0, ev: null };
      const period = () => (regs.get(0x28) + 1) * (regs.get(0x2C) + 1);
      const running = () => (regs.get(0x00) & 1) !== 0;
      const arm = () => {
        if (t.ev) this.cancel(t.ev);
        t.ev = null;
        if (!running()) return;
        const p = period(), at = t.start + Math.ceil((this.cpu.cycles - t.start + 1) / p) * p;
        t.ev = this.schedule(at, () => { t.ev = null; update(); arm(); });
      };
      const update = () => {
        regs.set(0x10, regs.get(0x10) | 1);                       // UIF
        if (regs.get(0x0C) & 1) this.irq(line);                    // UIE
        if (regs.get(0x0C) & 0x100) this.dmaRequest(name + '_UP'); // UDE
      };
      t.count = () => running() ? Math.floor((this.cpu.cycles - t.start) / (regs.get(0x28) + 1)) % (regs.get(0x2C) + 1) : regs.get(0x24);
      return io((off) => off === 0x24 ? t.count() : regs.get(off), (off, v) => {
        if (off === 0x10) { regs.set(0x10, regs.get(0x10) & v); return; }   // (rc_w0)
        if (off === 0x14) { if (v & 1) { t.start = this.cpu.cycles; regs.set(0x24, 0); arm(); } return; }   // UG
        if (off === 0x24) { regs.set(0x24, v & 0xFFFF); t.start = this.cpu.cycles - (v & 0xFFFF) * (regs.get(0x28) + 1); arm(); return; }
        const was = running(), at = t.count();
        regs.set(off, v);
        if (off === 0x00 && running() && !was) t.start = this.cpu.cycles - regs.get(0x24) * (regs.get(0x28) + 1);
        if (off === 0x00 && !running() && was) regs.set(0x24, at);   // (stopped: the count held)
        if (off === 0x00 || off === 0x28 || off === 0x2C) arm();
        if (off === 0x0C || off === 0x00) this.pwmCheck();
      });
    }

    // ---- DMA1: 7 channels, each's request picked by SYSCFG CFGR3 / CFGR4 ----
    dma() {
      const ch = this.dmaCh = [];
      for (let i = 0; i < 7; i++) ch.push({ n: i + 1, ccr: 0, cndtr: 0, cpar: 0, cmar: 0, count: 0, p: 0, m: 0 });
      this.dmaIsr = 0;
      const base = (off) => off >= 8 ? (off - 8) / 20 | 0 : -1;
      return io((off) => {
        if (off === 0) return this.dmaIsr;
        if (off === 4) return 0;
        const i = base(off), c = ch[i];
        if (!c) return 0;
        switch ((off - 8) % 20) { case 0: return c.ccr; case 4: return c.count; case 8: return c.cpar; case 12: return c.cmar; default: return 0; }
      }, (off, v) => {
        if (off === 4) { this.dmaIsr &= ~v; return; }
        if (off === 0) return;
        const i = base(off), c = ch[i];
        if (!c) return;
        switch ((off - 8) % 20) {
          case 0: {
            const was = c.ccr & 1;
            c.ccr = v & 0x7FFF;
            if ((v & 1) && !was) { c.count = c.cndtr; c.p = c.cpar; c.m = c.cmar; }
            this.pwmCheck();
            if ((v & 1) && !was) this.dmaKick(c);
            return;
          }
          case 4: c.cndtr = v & 0xFFFF; if (!(c.ccr & 1)) c.count = c.cndtr; return;
          case 8: c.cpar = v; return;
          case 12: c.cmar = v; return;
        }
      });
    }
    // The request a channel takes (its SYSCFG map code)
    dmaMap(n) {
      const s = this.syscfgRegs;
      return n <= 4 ? (s.get(0x08) >>> (8 * (n - 1))) & 0x3F : (s.get(0x0C) >>> (8 * (n - 5))) & 0x3F;
    }
    static get MAP() { return { 5: 'SPI2_RD', 6: 'SPI2_WR', 3: 'SPI1_RD', 4: 'SPI1_WR', 36: 'TIM3_UP', 38: 'TIM6_UP', 39: 'TIM7_UP', 46: 'TIM16_UP' }; }
    dmaRequest(name) {
      for (const c of this.dmaCh) if ((c.ccr & 1) && Py32.MAP[this.dmaMap(c.n)] === name && !c.pwm) this.dmaOne(c);
    }
    // One transfer of a channel: false when it has nothing left
    dmaOne(c) {
      if (!(c.ccr & 1) || !c.count) return false;
      const m = this.mem, toPeriph = (c.ccr & 0x10) !== 0;
      const psz = 1 << ((c.ccr >> 8) & 3), msz = 1 << ((c.ccr >> 10) & 3);
      const rd = (a, sz) => sz === 4 ? m.r32(a) : sz === 2 ? m.r16(a) : m.r8(a);
      const wr = (a, sz, v) => sz === 4 ? m.w32(a, v) : sz === 2 ? m.w16(a, v) : m.w8(a, v);
      if (toPeriph) wr(c.p, psz, rd(c.m, msz)); else wr(c.m, msz, rd(c.p, psz));
      if (c.ccr & 0x40) c.p = (c.p + psz) >>> 0;
      if (c.ccr & 0x80) c.m = (c.m + msz) >>> 0;
      c.count--;
      const sh = 4 * (c.n - 1);
      if (c.count === 0) {
        this.dmaIsr |= (3 << sh);                                     // GIF, TCIF
        if (c.ccr & 0x20) { c.count = c.cndtr; c.p = c.cpar; c.m = c.cmar; }   // circular
        if (c.ccr & 2) this.irq(c.n === 1 ? 9 : c.n <= 3 ? 10 : 11);
      }
      return c.count > 0;
    }
    // A channel just enabled: memory-to-memory runs at once; an SPI's channels run its whole transfer
    dmaKick(c) {
      if (c.ccr & 0x4000) { while (this.dmaOne(c)); return; }
      const req = Py32.MAP[this.dmaMap(c.n)];
      if (req && req.startsWith('SPI')) this.spiDmaPump(+req[3]);
    }
    // A timer's update DMA writing a circular table into a GPIO's BSRR: a software PWM - its duty given to the
    // board, not its every transfer stepped (the backlight's: 128000 a second)
    pwmCheck() {
      if (!this.dmaCh || !this.ports) return;
      for (const c of this.dmaCh) {
        const req = Py32.MAP[this.dmaMap(c.n)] || '';
        const port = { 0x50000018: 'A', 0x50000418: 'B', 0x50000818: 'C', 0x50001418: 'F' }[c.cpar];
        const tim = req.endsWith('_UP') && this.timers[req.slice(0, -3)];
        const on = !!(port && tim && (c.ccr & 1) && (c.ccr & 0x20) && (c.ccr & 0x10) && (tim.regs.get(0x00) & 1) && (tim.regs.get(0x0C) & 0x100));
        if (on) {
          const n = c.cndtr, words = [];
          for (let i = 0; i < n; i++) words.push(this.mem.r32((c.cmar + 4 * i) >>> 0));
          let mask = 0;
          for (const w of words) mask |= (w | (w >>> 16)) & 0xFFFF;
          for (let pin = 0; pin < 16; pin++) {
            if (!(mask & (1 << pin))) continue;
            let level = (this.odr(port) >> pin) & 1, high = 0;   // (the table run through twice: the level it settles to)
            for (let k = 0; k < 2 * n; k++) { const w = words[k % n]; if (w & (1 << pin)) level = 1; if (w & (1 << (pin + 16))) level = 0; if (k >= n) high += level; }
            this.board.pwm(port, pin, high / n);
          }
          c.pwm = { port, mask };
        } else if (c.pwm) {
          for (let pin = 0; pin < 16; pin++) if (c.pwm.mask & (1 << pin)) this.board.pwm(c.pwm.port, pin, null);
          c.pwm = null;
        }
      }
    }

    // ---- SPI: a byte out, the board's byte back at once (no clock time) ----
    spiDev(n) {
      const regs = new Regs(16), s = this.spis[n] = { regs, rx: 0, rxne: false };
      s.exchange = (b) => { s.rx = this.board.spi(n, b & 0xFF) & 0xFF; s.rxne = true; };
      return io((off) => {
        if (off === 0x08) return 2 | (s.rxne ? 1 : 0);              // TXE, RXNE; never busy
        if (off === 0x0C) { s.rxne = false; return s.rx; }
        return regs.get(off);
      }, (off, v) => {
        if (off === 0x0C) { s.exchange(v); return; }
        regs.set(off, v);
        if (off === 0x04) this.spiDmaPump(n);
      });
    }
    // The SPI's DMA: each byte the TX channel writes is exchanged, its answer taken by the RX channel
    spiDmaPump(n) {
      const s = this.spis[n], cr2 = s.regs.get(0x04);
      if (!(cr2 & 2)) return;                                       // TXDMAEN
      const find = (what) => this.dmaCh.find((c) => (c.ccr & 1) && Py32.MAP[this.dmaMap(c.n)] === `SPI${n}_${what}`);
      const tx = find('WR'), rx = (cr2 & 1) ? find('RD') : null;
      if (!tx) return;
      if ((cr2 & 1) && !rx) return;                                 // (RX's channel not on yet: when it is)
      while (tx.count) {
        this.dmaOne(tx);
        if (rx && rx.count) this.dmaOne(rx);
      }
    }

    // ---- ADC1: a software-started conversion done at once ----
    adc() {
      const regs = new Regs(32);
      return io((off) => {
        if (off === 0x50) { regs.set(0x00, regs.get(0x00) & ~2); return regs.get(0x50); }
        if (off === 0x08) return regs.get(0x08) & ~(4 | 8 | (1 << 22));   // CAL, RSTCAL, SWSTART: done
        return regs.get(off);
      }, (off, v) => {
        if (off === 0x00) { regs.set(0x00, regs.get(0x00) & v); return; }
        regs.set(off, v);
        if (off === 0x08 && (v & (1 << 22))) {
          regs.set(0x50, this.board.adc(regs.get(0x38) & 0x1F) & 0xFFF);
          regs.set(0x00, regs.get(0x00) | 2 | 0x10);                // EOC, STRT
        }
      });
    }

    // ---- CRC: CRC-32 (0x04C11DB7, MSB first), a word / half / byte fed at a time ----
    crc() {
      let dr = 0xFFFFFFFF, idr = 0;
      const feed = (v, bits) => {
        for (let i = bits - 1; i >= 0; i--) {
          const b = ((dr >>> 31) ^ (v >>> i)) & 1;
          dr = ((dr << 1) ^ (b ? 0x04C11DB7 : 0)) >>> 0;
        }
      };
      return {
        read: (off, size) => off < 4 ? subRead(dr, off, size) : off < 8 ? idr & 0xFF : 0,
        write: (off, size, v) => {
          if (off < 4) feed(v >>> 0, size * 8);
          else if (off < 8) idr = v & 0xFF;
          else if (off >= 8 && (v & 1)) dr = 0xFFFFFFFF;
        },
      };
    }

    // ---- USART1: sent at once, nothing received (yet) ----
    usart() {
      const regs = new Regs(8);
      return io((off) => off === 0x00 ? 0xC0 : regs.get(off), (off, v) => {
        if (off === 0x04) { if (this.board.uart) this.board.uart(v & 0xFF); return; }
        regs.set(off, v);
      });
    }
  }

  root.Py32 = { Py32, HZ, FLASH, SRAM, CpuFault };
})(typeof globalThis !== 'undefined' ? globalThis : this);
