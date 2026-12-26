// The BK4819 / BK4829 transceiver as the firmware sees it over its 3-wire bus (k1board.js plugs it in as `rf`):
// the registers, and behind them the air (air.js) -
//   receive    REG_38/39 the frequency; REG_67 RSSI, REG_65 noise, REG_63 glitch from the air; REG_0C bit 1 the
//              squelch (RSSI, noise, glitch against their levels), with squelch lost (opened) / found (closed) interrupts
//   interrupts REG_3F the enabled ones, REG_0C bit 0 one pending, REG_02 (write 0, read) the next one's flags
//   transmit   carrier = TX DSP on (REG_30 bit 1), the PA enabled (REG_33 GPIO1) and its output on (REG_36 bit 7);
//              tone 1 (REG_70/71) on the air or in the speaker; REG_50 bit 15 mutes TX audio
//   FSK        the modem (REG_58-5F): packets to and from the other radios on the air
//   LEDs       REG_33's GPIO5 / GPIO6 (on the K1 swapped: green GPIO5, red GPIO6)
// Not yet: CTCSS / DCS and DTMF detection (their interrupts never come), the AGC, VOX.
(function (root) {
  'use strict';

  // (the chip's words are the mute's: 'squelch lost' - the mute gone - is a signal heard; 'found' its end)
  const SQL_FOUND = 0x0008, SQL_LOST = 0x0004;

  class Bk4819 {
    // o: { now() ms, air, log(kind, text), sound(state), fskNoise (mean ms), callsign, speaker() (the audio amp on) }
    constructor(o) {
      this.o = o;
      this.regs = new Uint16Array(128);
      this.sql = false;                      // the squelch as last reported
      this.soundKey = '';
      this.fskReset();
    }
    now() { return this.o.now(); }
    log(k, t) { if (this.o.log) this.o.log(k, t); }

    // ---- what the registers mean ----
    tuned() { return (this.regs[0x38] | (this.regs[0x39] << 16)) >>> 0; }
    carrier() { const r = this.regs; return (r[0x30] & 2) !== 0 && (r[0x33] & 0x20) !== 0 && (r[0x36] & 0x80) !== 0; }
    // the TX level (dBm as the other radios hear it): from the PA bias, 0-255
    txLevel() { return -80 + 30 * ((this.regs[0x36] >> 8) / 255); }
    leds() { const g = this.regs[0x33]; return { green: (g & 0x02) !== 0, red: (g & 0x01) !== 0 }; }
    narrow() { return ((this.regs[0x43] >> 4) & 7) >= 4; }
    // REG_47 <11:8> the AF output: 7 AM, 5 USB (and the others FM, for the air's demodulator)
    modulation() { const af = (this.regs[0x47] >> 8) & 15; return af === 7 ? 1 : af === 5 ? 2 : 0; }
    rxFilter() { const a = this.o.air; a.rxBw = this.narrow() ? 625 : 1250; a.rxMod = this.modulation(); }
    rssi() { this.rxFilter(); return this.o.air.rssi(this.tuned(), this.now()); }
    rssiRaw() { return Math.max(0, Math.min(511, Math.round((this.rssi() + 160) * 2))); }
    // The indicators the squelch compares (the chip's REG_65 noise and REG_63 glitch, high on no signal)
    noiseOf(dbm) { return Math.max(0, Math.min(127, Math.round(80 - (dbm + 120) * 1.5))); }
    glitchOf(dbm) { return Math.max(0, Math.min(255, Math.round(120 - (dbm + 120) * 3))); }
    // The squelch, as BK4819_SetupSquelch sets it: it opens when the RSSI is at REG_78 <15:8> or above (units
    // (dBm + 160) * 2), the noise at REG_4F <7:0> or below and the glitch at REG_4E <7:0> or below; it closes when
    // one goes past its close level (REG_78 <7:0>, REG_4F <15:8>, REG_4D <7:0>).
    squelchOpen() {
      if (this.carrier() || !(this.regs[0x30] & 1)) return false;   // transmitting, or RX DSP off
      const r = this.regs, dbm = this.rssi(), raw = Math.max(0, Math.min(511, Math.round((dbm + 160) * 2)));
      const noise = this.noiseOf(dbm), glitch = this.glitchOf(dbm);
      if (!this.sql) return raw >= (r[0x78] >> 8) && noise <= (r[0x4F] & 0x7F) && glitch <= (r[0x4E] & 0xFF);
      return raw >= (r[0x78] & 0xFF) && noise <= ((r[0x4F] >> 8) & 0x7F) && glitch <= (r[0x4D] & 0xFF);
    }
    audioSample() { this.rxFilter(); return this.o.air.sample(this.tuned(), this.now()); }

    // ---- the bus ----
    read(reg) {
      reg &= 0x7F;
      this.fskRun();
      switch (reg) {
        case 0x02: return this.fsk.cur;
        case 0x5F: return this.fsk.rx.length ? this.fsk.rx.shift() : 0;
        case 0x0B: return (this.regs[0x0B] & ~0x10) | (this.fsk.crcErr ? 0x10 : 0);
        case 0x67: return (this.regs[0x67] & ~0x1FF) | this.rssiRaw();     // RSSI: (dBm + 160) * 2, 9 bits
        case 0x0C: {                                   // bit 0: an interrupt waits; bit 1: the squelch open
          // the squelch detector decides every 10 ms (it has time constants: an RSSI between REG_78's levels, or
          // levels set the wrong way round, does not make it flip at every read)
          const T = this.now();
          if (this.sqlAt === undefined || T - this.sqlAt >= 10 || T < this.sqlAt) {
            this.sqlAt = T;
            const open = this.squelchOpen();
            if (open !== this.sql) { this.sql = open; this.irq(open ? SQL_LOST : SQL_FOUND); }
          }
          return (this.regs[0x0C] & ~3) | (this.sql ? 2 : 0) | (this.fsk.queue.length ? 1 : 0);
        }
        case 0x65: return (this.regs[0x65] & ~0x7F) | this.noiseOf(this.rssi());     // noise: low on a signal
        case 0x63: return (this.regs[0x63] & ~0xFF) | this.glitchOf(this.rssi());    // glitch
        default: return this.regs[reg];
      }
    }
    write(reg, v) {
      reg &= 0x7F;
      const fifo = reg === 0x5F || reg === 0x02;       // the FIFO and the interrupt latch, not registers
      if (!fifo) this.regs[reg] = v;
      this.fskRun();
      this.fskWrite(reg, v);
      if (fifo) return;
      // the receiver (re)started: a signal is found anew, after the detector's open delay (REG_4E <13:11>, ~2 ms a step)
      if (reg === 0x30) { this.sql = false; this.sqlAt = this.now() - 10 + 2 * ((this.regs[0x4E] >> 11) & 7) + 2; }
      if ([0x30, 0x33, 0x36, 0x50, 0x70, 0x71].includes(reg) || ((reg === 0x38 || reg === 0x39) && this.carrier())) this.soundChanged();
    }
    irq(flags) { const f = flags & this.regs[0x3F]; if (f) this.fsk.queue.push(f); }

    // ---- sound: what the speaker plays, what goes on the air ----
    toneHz() { return Math.round(this.regs[0x71] * 131072 / 1353245); }   // REG_71 = Hz * 10.32444
    toneOn() { return (this.regs[0x70] & 0x8000) !== 0; }
    soundChanged() {
      const carrier = this.carrier(), muted = (this.regs[0x50] & 0x8000) !== 0, speaker = !!(this.o.speaker && this.o.speaker());
      const state = { T: this.now(), speakerHz: speaker && this.toneOn() && !carrier ? this.toneHz() : 0, txOn: carrier,
                      txHz: carrier && !muted && this.toneOn() ? this.toneHz() : 0, txFreq: this.tuned(),
                      power: carrier ? Math.round((this.txLevel() + 80) / 4) : null, audioPath: speaker, fm: 0,
                      toneType: 0, toneCode: 0, mod: this.modulation() };
      const key = JSON.stringify([state.speakerHz, state.txOn, state.txHz, state.txFreq, state.audioPath, state.power]);
      if (key === this.soundKey) return;
      this.soundKey = key;
      if (this.o.sound) this.o.sound(state);
    }

    // ---- the FSK modem (REG_58-5F, interrupts in REG_02 / REG_3F / REG_0C) ----
    // TX words into the REG_5F FIFO, REG_59 bit 11 sends them; received words come out of REG_5F, with
    // FIFO-almost-full and RX-finished interrupts. A packet goes to the other radios on the air, which
    // receive it when tuned there with the same FSK settings.
    fskReset() { this.fsk = { tx: [], rx: [], queue: [], cur: 0, events: [], crcErr: false }; }
    fskCfg() {
      const r = this.regs;
      return { mode: r[0x58] & 0xFFF0, crc: r[0x5C], len: r[0x5D] >> 8, sync: [r[0x5A], r[0x5B]], scramble: (r[0x59] >> 13) & 1, sl: (r[0x59] >> 3) & 1 };
    }
    fskBaud() { const m = (this.regs[0x58] >> 13) & 7; return m === 2 || m === 4 ? 2400 : 1200; }
    fskRxOn() { return (this.regs[0x58] & 1) && (this.regs[0x59] & 0x1000); }
    noiseDraw() {                                      // the noise's own xorshift32: 0 <= x < 1
      let x = this.fsk.noiseRng; x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
      this.fsk.noiseRng = x; return x / 4294967296;
    }
    fskRun() {                                         // what is due by now
      const T = this.now(), noise = this.o.fskNoise;
      // FSK noise (mean ms between): on a real radio noise now and then matches the sync word - a sync IRQ, a few
      // garbage words, and no end. The moments come from the radio's own generator, seeded by its callsign.
      if (noise && this.fsk.noiseNext === undefined) {
        let h = 2166136261; for (const c of String(this.o.callsign || 'X')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        this.fsk.noiseRng = h >>> 0 || 1;
        this.fsk.noiseNext = T + this.noiseDraw() * noise * 2;
      }
      if (noise && T >= this.fsk.noiseNext) {
        this.fsk.noiseNext += Math.max(20, -Math.log(1 - this.noiseDraw()) * noise);
        const busy = this.fskWindows().some((w) => w.start <= T + 60 && w.end >= T);
        if (this.fskRxOn() && !this.carrier() && !busy) {
          const list = [{ T, irq: 0x0002 }];
          for (let i = 1; i <= 4; i++) list.push({ T: T + i * 13.3, word: (this.noiseDraw() * 65536) & 0xFFFF });
          list.push({ T: T + 53.5, irq: 0x1000 });
          this.fskSchedule(list);
          this.log('fsk', 'FSK noise: a false sync, no end');
        }
      }
      const ev = this.fsk.events;
      while (ev.length && ev[0].T <= T) {
        const e = ev.shift();
        if (e.word !== undefined) {
          if (this.fsk.rx.length >= 8) {               // the RX FIFO: 8 words; read too late, the frame is lost
            if (!this.fsk.overflow) this.log('fsk', 'FSK RX FIFO overflow: the firmware read too late, the frame is lost');
            this.fsk.overflow = true;
          } else this.fsk.rx.push(e.word);
        }
        if (e.irq & 0x0002) this.fsk.overflow = false;
        if (e.irq) this.irq(e.irq);
        if (e.crc !== undefined) this.fsk.crcErr = e.crc;
      }
    }
    fskSchedule(list) { this.fsk.events.push(...list); this.fsk.events.sort((a, b) => a.T - b.T); }
    fskWrite(reg, v) {
      const f = this.fsk;
      if (reg === 0x5F) { if (f.tx.length < 64) f.tx.push(v); return; }
      if (reg === 0x02) { f.cur = f.queue.length ? f.queue.shift() : 0; return; }
      if (reg !== 0x59) return;
      if (v & 0x8000) f.tx = [];
      if (v & 0x4000) { f.rx = []; f.events = f.events.filter((e) => e.word === undefined && !(e.irq & 0x3000)); }
      if ((v & 0x0800) && (this.regs[0x58] & 1)) this.fskSend();
    }
    fskSend() {
      const f = this.fsk, words = f.tx.splice(0), cfg = this.fskCfg(), T = this.now();
      const bytes = ((this.regs[0x59] >> 4) & 15) + 1 + (cfg.sl ? 4 : 2) + words.length * 2 + (cfg.crc ? 2 : 0);
      const ms = bytes * 8 * 1000 / this.fskBaud();
      this.fskSchedule([{ T: T + ms, irq: 0x8000 }]);  // TX finished
      if (!this.carrier()) { this.log('note', 'An FSK packet was sent with the PA off: nobody hears it'); return; }
      this.log('fsk', `FSK packet of ${words.length} words sent on ${(this.tuned() / 100000).toFixed(5)} MHz (${ms.toFixed(0)} ms)`);
      this.fskDeaf(T, T + ms);                         // a radio cannot receive while it transmits
      const air = this.o.air;
      if (air.fsk) air.fsk({ T, freq: this.tuned(), words, cfg, ms, level: this.txLevel(), bw43: this.regs[0x43] & 0x70,
                             preMs: (bytes - words.length * 2 - (cfg.crc ? 2 : 0)) * 8 * 1000 / this.fskBaud() });
    }
    // Packets being received (their time on the air), for collisions and half duplex.
    fskWindows() { const f = this.fsk; f.wins = (f.wins || []).filter((w) => w.end > this.now() - 2000); return f.wins; }
    // Spoil a packet already scheduled: random bits, CRC error at the end (two packets at once on one frequency).
    fskSpoil(w) {
      if (w.spoilt) return;
      w.spoilt = true;
      for (const e of this.fsk.events) if (e.pid === w.id) {
        if (e.word !== undefined) e.word = (e.word ^ (Math.random() * 65536)) & 0xFFFF;
        if (e.crc !== undefined) e.crc = true;
      }
      this.log('fsk', 'FSK collision: two packets at once on ' + (w.freq / 100000).toFixed(5) + ' MHz, both spoilt');
    }
    fskDeaf(a, b) {
      for (const w of this.fskWindows()) if (w.start < b && a < w.end) {
        this.fsk.events = this.fsk.events.filter((e) => e.pid !== w.id || e.T < a);
        w.end = Math.min(w.end, a);
      }
    }
    // A packet from another radio, starting at local time t0.
    fskReceive(pkt, t0) {
      if (!this.fskRxOn() || this.carrier()) return false;
      if (Math.abs(this.tuned() - pkt.freq) > (this.narrow() ? 625 : 1250) / 2) return false;
      const me = this.fskCfg(), them = pkt.cfg;
      if (me.mode !== them.mode || me.len !== them.len || me.sync[0] !== them.sync[0] || me.sync[1] !== them.sync[1] || me.sl !== them.sl) return false;
      const scrambleOk = me.scramble === them.scramble, words = pkt.words.slice(0, (me.len + 1) >> 1);
      const per = 16 * 1000 / this.fskBaud(), thr = (this.regs[0x5E] & 0xFF) || 4;
      const start = Math.max(t0, this.now()), T0 = start + pkt.preMs;
      const end = T0 + (words.length + (me.crc ? 1 : 0)) * per;
      const id = (this.fsk.nextId = (this.fsk.nextId || 0) + 1), lvl = pkt.level === undefined ? -60 : pkt.level;
      let spoilt = false;
      // a sender's filter (REG_43) wider than the receiver's: the frame comes through distorted most of the time
      if (pkt.bw43 !== undefined && pkt.bw43 < (this.regs[0x43] & 0x70) && Math.random() < 0.7) {
        spoilt = true;
        this.log('fsk', 'FSK frame distorted: the sender\'s REG_43 filter is wider than the receiver\'s');
      }
      // collisions: FM capture lets a signal 10 dB stronger through; otherwise neither is read correctly
      for (const w of this.fskWindows()) if (w.end > start && w.start < end) {
        if (lvl >= w.lvl + 10) this.fskSpoil(w);
        else if (w.lvl >= lvl + 10) { this.log('fsk', 'FSK packet lost under a stronger one'); return false; }
        else { this.fskSpoil(w); spoilt = true; }
      }
      this.fskWindows().push({ id, start, end, lvl, freq: pkt.freq, spoilt });
      if (spoilt && this.fskWindows().some((w) => w.id !== id && w.end > start && w.start <= start && !(w.lvl >= lvl + 10))) {
        this.log('fsk', 'FSK packet not read: the receiver is on the one that started first');
        return true;
      }
      const list = [{ T: T0, irq: 0x0002, pid: id }];   // sync found
      words.forEach((w, i) => {
        const T = T0 + (i + 1) * per;
        let v = scrambleOk ? w : (w ^ 0xA5C3) & 0xFFFF;
        if (spoilt) v = (v ^ (Math.random() * 65536)) & 0xFFFF;
        list.push({ T, word: v, pid: id });
        if ((i + 1) % thr === 0 && i + 1 < words.length) list.push({ T: T + 0.01, irq: 0x1000, pid: id });
      });
      // the chip's CRC check (REG_0B bit 4) only fits the 72-byte Aircopy frame: other lengths report an error
      const crcOn = (me.crc & 0x40) !== 0, crcBad = crcOn && me.len !== 71;
      list.push({ T: end, crc: spoilt || !scrambleOk || me.crc !== them.crc || crcBad, pid: id }, { T: end + 0.01, irq: 0x2000, pid: id });
      this.fskSchedule(list);
      this.log('fsk', `FSK packet of ${words.length} words received on ${(pkt.freq / 100000).toFixed(5)} MHz` + (spoilt ? ' (collision: spoilt)' : ''));
      return true;
    }
  }

  root.Bk4819 = { Bk4819 };
})(typeof globalThis !== 'undefined' ? globalThis : this);
