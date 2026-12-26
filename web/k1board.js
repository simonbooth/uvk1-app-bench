// The UV-K1's board around its PY32F071 (py32.js): what hangs off the MCU's pins and buses, as the firmware's
// drivers (target/k1) drive it -
//   ST7565 LCD      SPI1, CS PB2, A0 PA6 - 132 x 64 RAM, the panel's 128 columns from column 4
//   keypad          columns PB6:3 driven low one at a time, rows PB15:12 read (pulled up); side keys rows 0/1 to
//                   ground; PTT PB10 to ground
//   BK4829          a 3-wire bus bit-banged: CS PF9, SCL PB8, SDA PB9 (read: PB9 an input, the chip drives it)
//   BK1080          I2C bit-banged, SCK PF5, SDA PF6 (acknowledged, its registers read 0 for now)
//   PY25Q16 flash   SPI2, CS PA3 - 2 MiB: the settings (EEPROM emulation), the apps, the assets
//   backlight PF8, flashlight PC13 - software PWM (TIM7 / TIM16 DMA into the port: py32.js reports the duty)
//   speaker amp     PA8 (the audio path)
// A radio model for the BK4829 (bk4819.js: its registers, the air) plugs in as `rf` (read(reg), write(reg, v)).
(function (root) {
  'use strict';

  const KEYS = {   // [column (0: none - the side keys), row]: keyboard.c's matrix
    SIDE1: [0, 0], SIDE2: [0, 1],
    MENU: [1, 0], 1: [1, 1], 4: [1, 2], 7: [1, 3],
    UP: [2, 0], 2: [2, 1], 5: [2, 2], 8: [2, 3],
    DOWN: [3, 0], 3: [3, 1], 6: [3, 2], 9: [3, 3],
    EXIT: [4, 0], STAR: [4, 1], 0: [4, 2], F: [4, 3],
  };

  class K1Board {
    constructor(flashBytes) {
      this.flash = flashBytes || new Uint8Array(0x200000).fill(0xFF);
      this.lcdRam = new Uint8Array(9 * 132);   // pages 0-8, columns 0-131
      this.lcd = { page: 0, col: 0, on: false, inverse: false, start: 0, contrast: 31, pend: null };
      this.screen = new Uint8Array(1024);     // the panel as shown: 8 pages x 128 columns (st7565-pages)
      this.screenDirty = true;
      this.keys = new Set();                  // keys held (KEYS' names, 'PTT')
      this.bk = { cs: true, scl: true, bits: 0, n: 0, reg: 0, read: false, out: 0, sda: 1 };
      this.i2c = { scl: true, sda: true, bit: 0, n: 0, byte: 0, ack: false, active: false };
      this.spiFlash = { sel: false, buf: [], out: 0xFF, wel: false };
      this.backlight = 0;                     // 0-1
      this.flashlight = 0;
      this.speaker = false;                   // the audio amplifier (PA8)
      this.pwmDuty = {};
      this.rf = null;                         // the BK4829's registers: { read(reg), write(reg, v) }
      this.regs = new Uint16Array(128);       // (until a radio model is plugged in)
      this.battery = 0x7A0;                   // ADC channel 8's reading
      this.audioIn = () => 2048;              // ADC channel 4 (the RX audio): 0-4095
      this.onUart = null;
    }
    attach(soc) { this.soc = soc; }

    // A new radio's factory data, where the K1 keeps it (SPI flash 0x010000 = EEPROM 0x1E00-0x1FFF, the K5's
    // calibration layout) - written only if that sector is blank; the rest left erased (the firmwares take their
    // defaults):
    //   0x1E00 UHF / 0x1E60 VHF squelch: six rows 16 bytes apart (open / close RSSI, open / close noise, close /
    //          open glitch), a byte per level 1-9 - made for `rf`'s indicators (noiseOf, glitchOf): level 1 opens at
    //          -116 dBm (clear of the air's -122 dBm noise), level 9 at -100 dBm (radio.c halves the open RSSI, doubles the open noise and glitch)
    //   0x1ED0 TX power: a row per band, the PA bias at low / mid / high (three points each) - radio.c's own dump
    //   0x1F40 battery: ADC readings at its levels ([3] = 7.6 V)
    factory(rf) {
      const CAL = 0x010000, f = this.flash;
      if (!f.subarray(CAL, CAL + 0x200).every((b) => b === 0xFF)) return;
      if (rf) for (const base of [0x00, 0x60]) {
        for (let L = 1; L <= 9; L++) {
          const dbm = -116 + 16 * (L - 1) / 8, raw = Math.round((dbm + 160) * 2);
          const noise = Math.ceil(rf.noiseOf(dbm) / 2), glitch = Math.ceil(rf.glitchOf(dbm) / 2);
          const row = [Math.min(255, raw * 2), raw - 6, noise, Math.min(127, noise * 2 + 6), Math.min(255, glitch * 2 + 12), glitch];
          row.forEach((v, i) => { f[CAL + base + i * 0x10 + L] = v; });
        }
        for (let i = 0; i < 6; i++) f[CAL + base + i * 0x10] = 0;
      }
      const pa = [[0x32, 0x64, 0x8C], [0x32, 0x64, 0x8C], [0x5F, 0x69, 0x87], [0x32, 0x64, 0x8C], [0x5F, 0x69, 0x87], [0x5F, 0x69, 0x87], [0x32, 0x64, 0x8C]];
      pa.forEach((lv, band) => lv.forEach((v, op) => f.fill(v, CAL + 0xD0 + band * 16 + op * 3, CAL + 0xD0 + band * 16 + op * 3 + 3)));
      const bat = [1780, 1880, 1960, 2040, 2120, 2300];
      bat.forEach((v, i) => { f[CAL + 0x140 + 2 * i] = v & 0xFF; f[CAL + 0x141 + 2 * i] = v >> 8; });
      this.battery = 2100;                    // ~7.8 V on that calibration
    }

    // ---- pins ----
    gpio(port, odr, before) {
      const changed = odr ^ before;
      if (port === 'B' && (changed & 0x300)) this.bkPins();
      if (port === 'F' && (changed & 0x200)) this.bkPins();
      if (port === 'A' && (changed & 8)) this.spiFlashCs(!(odr & 8));
      if (port === 'A' && (changed & 0x100)) { this.speaker = !!(odr & 0x100); if (this.rf && this.rf.soundChanged) this.rf.soundChanged(); }
      if (port === 'F' && (changed & 0x60)) this.i2cPins();
      if (port === 'F' && (changed & 0x100) && !('F8' in this.pwmDuty)) this.backlight = (odr >> 8) & 1;
      if (port === 'C' && (changed & 0x2000) && !('C13' in this.pwmDuty)) this.flashlight = (odr >> 13) & 1;
    }
    pwm(port, pin, duty) {
      const k = port + pin;
      if (duty === null) { delete this.pwmDuty[k]; duty = (this.soc.odr(port) >> pin) & 1; } else this.pwmDuty[k] = duty;
      if (k === 'F8') this.backlight = duty;
      if (k === 'C13') this.flashlight = duty;
    }
    input(port) {
      if (port === 'B') {
        const soc = this.soc, odr = soc.odr('B');
        let rows = 0xF000;                    // released: pulled up
        for (const k of this.keys) {
          const at = KEYS[k];
          if (!at) continue;
          const [col, row] = at;
          const colPin = 6 - (col - 1);
          const driven = col === 0 || (soc.pinMode('B', colPin) === 1 && !(odr & (1 << colPin)));
          if (driven) rows &= ~(1 << (15 - row));
        }
        const ptt = this.keys.has('PTT') ? 0 : 0x400;
        const sda = this.bk.sda ? 0x200 : 0;
        return { mask: 0xF000 | 0x400 | 0x200, value: rows | ptt | sda };
      }
      if (port === 'F') return { mask: 0x40, value: this.i2c.ack ? 0 : 0x40 };
      return { mask: 0, value: 0 };
    }
    mode() {}

    // ---- the BK4829's 3-wire bus: 8 address bits (bit 7: read), then 16 data bits, MSB first, on SCL's rising edge
    bkPins() {
      const soc = this.soc, b = this.bk;
      const cs = (soc.odr('F') >> 9) & 1, scl = (soc.odr('B') >> 8) & 1, sda = (soc.odr('B') >> 9) & 1;
      if (cs && !b.cs) {                      // released: a write's end
        b.n = 0; b.read = false;
      }
      if (!cs && b.cs) { b.n = 0; b.bits = 0; b.read = false; }
      b.cs = !!cs;
      if (!cs && scl && !b.scl) {             // a rising edge
        if (b.read) {
          b.n++;
          b.sda = (b.out >> (15 - Math.min(15, b.n - 8))) & 1;
        } else {
          b.bits = ((b.bits << 1) | sda) & 0xFFFFFF;
          b.n++;
          if (b.n === 8 && (b.bits & 0x80)) {   // a read: the chip drives SDA from now, bit 15 first
            b.reg = b.bits & 0x7F;
            b.read = true;
            b.out = this.rfRead(b.reg);
            b.sda = (b.out >> 15) & 1;
          } else if (b.n === 24) {
            this.rfWrite((b.bits >> 16) & 0x7F, b.bits & 0xFFFF);
          }
        }
      }
      b.scl = !!scl;
    }
    rfRead(reg) { return this.rf ? this.rf.read(reg) & 0xFFFF : this.regs[reg]; }
    rfWrite(reg, v) { if (this.rf) this.rf.write(reg, v); else this.regs[reg] = v; }

    // ---- the BK1080's I2C: a start, bytes on SCL's rising edges, every 9th bit acknowledged ----
    i2cPins() {
      const soc = this.soc, s = this.i2c, odr = soc.odr('F');
      const scl = !!(odr & 0x20), sdaOut = soc.pinMode('F', 6) === 1 ? !!(odr & 0x40) : true;
      if (scl && s.scl && s.sda && !sdaOut) { s.active = true; s.n = 0; s.ack = false; }   // START
      else if (scl && s.scl && !s.sda && sdaOut) s.active = false;                        // STOP
      else if (s.active && scl && !s.scl) s.n++;
      else if (s.active && !scl && s.scl) s.ack = s.n % 9 === 8;   // (the 9th clock: the slave pulls SDA low)
      s.scl = scl;
      s.sda = sdaOut;
    }

    // ---- SPI ----
    spi(n, byte) {
      if (n === 1) { this.lcdByte(byte); return 0; }
      return this.spiFlashByte(byte);
    }

    // ---- the ST7565 ----
    lcdByte(b) {
      const soc = this.soc;
      if (soc.odr('B') & 4) return;           // CS high: not selected
      const L = this.lcd;
      if (soc.odr('A') & 0x40) {              // A0 high: display data
        if (L.page < 9 && L.col < 132) {
          this.lcdRam[L.page * 132 + L.col] = b;
          if (L.page < 8 && L.col >= 4) { this.screen[L.page * 128 + L.col - 4] = b; this.screenDirty = true; }
        }
        L.col++;
        return;
      }
      if (L.pend === 0x81) { L.contrast = b & 63; L.pend = null; return; }
      if ((b & 0xF0) === 0xB0) L.page = b & 0x0F;
      else if ((b & 0xF0) === 0x10) L.col = (L.col & 0x0F) | ((b & 0x0F) << 4);
      else if ((b & 0xF0) === 0x00) L.col = (L.col & 0xF0) | (b & 0x0F);
      else if ((b & 0xC0) === 0x40) L.start = b & 63;
      else if (b === 0xAE || b === 0xAF) { L.on = b === 0xAF; this.screenDirty = true; }
      else if (b === 0xA6 || b === 0xA7) { L.inverse = b === 0xA7; this.screenDirty = true; }
      else if (b === 0x81) L.pend = 0x81;
      else if (b === 0xE2) { L.page = 0; L.col = 0; L.start = 0; }
    }

    // ---- the PY25Q16 ----
    spiFlashCs(selected) {
      const s = this.spiFlash;
      if (!selected && s.sel) this.spiFlashEnd();
      s.sel = selected;
      s.buf = [];
      s.out = 0xFF;
    }
    spiFlashByte(b) {
      const s = this.spiFlash, f = this.flash;
      if (!s.sel) return 0xFF;
      const out = s.out;                      // (full duplex: this byte's answer was set by the bytes before it)
      s.buf.push(b);
      const k = s.buf.length, cmd = s.buf[0];
      const addr = () => (s.buf[1] << 16 | s.buf[2] << 8 | s.buf[3]) >>> 0;
      let next = 0xFF;
      if (cmd === 0x03 && k >= 4) next = f[(addr() + k - 4) & 0x1FFFFF];
      else if (cmd === 0x0B && k >= 5) next = f[(addr() + k - 5) & 0x1FFFFF];
      else if (cmd === 0x9F) next = [0x85, 0x60, 0x15][(k - 1) % 3];
      else if (cmd === 0x05 || cmd === 0x35) next = cmd === 0x05 ? (s.wel ? 2 : 0) : 0;
      else if (cmd === 0xAB && k >= 4) next = 0x14;
      else if (cmd === 0x06 && k === 1) s.wel = true;
      else if (cmd === 0x04 && k === 1) s.wel = false;
      s.out = next;
      return out;
    }
    spiFlashEnd() {
      const s = this.spiFlash, f = this.flash, b = s.buf;
      if (!s.wel || !b.length) return;
      const addr = (b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
      if (b[0] === 0x02 && b.length > 4) {
        for (let i = 4; i < b.length; i++) f[((addr & ~0xFF) | ((addr + i - 4) & 0xFF)) & 0x1FFFFF] &= b[i];
      } else if (b[0] === 0x20 && b.length >= 4) f.fill(0xFF, addr & 0x1FF000, (addr & 0x1FF000) + 0x1000);
      else if ((b[0] === 0x52 || b[0] === 0xD8) && b.length >= 4) {
        const sz = b[0] === 0x52 ? 0x8000 : 0x10000;
        f.fill(0xFF, addr & ~(sz - 1) & 0x1FFFFF, (addr & ~(sz - 1) & 0x1FFFFF) + sz);
      } else if (b[0] === 0xC7 || b[0] === 0x60) f.fill(0xFF);
      else return;
      s.wel = false;
      if (this.onFlashChange) this.onFlashChange();
    }

    // ---- the ADC's channels ----
    adc(ch) {
      if (ch === 8 || ch === 9) return this.battery;
      if (ch === 4) return this.audioIn();
      if (ch === 16) return 938;
      if (ch === 17) return 1489;            // VREFINT 1.2 V at 3.3 V
      return 0;
    }
    uart(b) { if (this.onUart) this.onUart(b); }

    // The panel as seen: blank when the display's off
    shown() { return this.lcd.on ? this.screen : new Uint8Array(1024); }
  }

  root.K1Board = { K1Board, KEYS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
