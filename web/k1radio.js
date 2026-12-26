// The emulated UV-K1, the whole system: the firmware image (firmware.js, or an ELF through elf.js) booted from
// reset on the PY32F071 (cpu.js + py32.js), the board around it (k1board.js) with the BK4829 (bk4819.js) on the
// page's air, and the 2 MiB external flash the page keeps (flash.js: settings, calibration, apps, assets).
// The page drives it as it drove the old host emulator: run(), press() / release(), the screen, the LEDs.
(function (root) {
  'use strict';
  const { Py32, HZ, CpuFault } = root.Py32;
  const { K1Board } = root.K1Board;
  const { Bk4819 } = root.Bk4819;
  const { crc32 } = root.ExtFlash;

  const ASSET_ZONE = 0x1CA000;                 // Fusion's asset zone 0 (MB_ASSET_REGION_BASE): the firmware's own slot
  const CAL_BATTERY = 0x010140;                // the battery calibration (EEPROM 0x1F40): [3] is 7.6 V

  function b64(s) {
    if (typeof atob === 'function') { const bin = atob(s), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
    return new Uint8Array(Buffer.from(s, 'base64'));
  }
  const hexBytes = (h) => Uint8Array.from((h.match(/../g) || []).map((x) => parseInt(x, 16)));

  class K1Radio {
    // fw: firmware.js's FW or elf.js's parseElf(); env: the page's { flash, air, audio, log, battery, fskNoise, callsign, uid }
    constructor(fw, env) {
      this.fw = fw;
      this.env = env;
      this.mode = 'main';                      // main (the firmware runs) | error (it faulted)
      this.message = '';
      this.fault = null;
      this.app = null;                         // (the firmware runs its apps itself: the page does not see them)
      this.callCounts = {};
      this.uses = new Uint32Array(0);
      this.serviceCount = 0;
      this.services = {};
      this.minSp = 0xFFFFFFFF;
      this.saver = false;
      this.profile = null;
      this.busyMs = 0;
      this.fm = { on: false, freq: 0, mute: true };

      const board = this.board = new K1Board(env.flash.bytes);
      const soc = this.soc = new Py32(board);
      board.attach(soc);
      const rf = this.rf = new Bk4819({
        now: () => this.T, air: env.air, log: (k, t) => this.log(k, t),
        sound: (s) => { if (env.audio) env.audio.state(s); if (env.air.tx) env.air.tx(s); },
        fskNoise: env.fskNoise, callsign: env.callsign, speaker: () => board.speaker,
      });
      board.rf = rf;
      board.audioIn = () => rf.audioSample();
      // (the firmware programs its flash a page at a time - thousands at a settings reset: the page hears once a slice)
      board.onFlashChange = () => { this.flashDirty = true; };
      this.regs = rf.regs;
      this.tx = { get carrier() { return rf.carrier(); } };

      // A new radio's flash: the factory calibration; the firmware's assets where UV Studio writes them
      let wrote = this.factoryData();
      wrote = this.assets() || wrote;
      if (wrote) env.flash.changed();

      soc.load(fw.segments.map(([a, d, lma]) => [lma === undefined ? a : lma, b64(d)]));
      soc.factory(env.uid);
      soc.onReset = () => this.reboot();
      soc.boot(fw.vtor || 0x08002800);
      this.setBattery(env.battery || 7.9);

      const S = fw.sym || {};
      this.vma = S.__mb_workspace_start || 0;
      this.apiLevel = 0;
      if (S.app_api) { try { this.apiLevel = soc.mem.r8(S.app_api + 1); } catch (e) { /* not in flash */ } }
    }
    log(kind, text) { if (this.env.log) this.env.log(kind, text); }

    // ---- the flash a radio leaves the factory with ----
    factoryData() {
      const f = this.env.flash.bytes;
      if (!f.subarray(0x010000, 0x010200).every((b) => b === 0xFF)) return false;
      this.board.factory(this.rf);
      this.log('flash', 'New radio: factory calibration written to the external flash (0x010000)');
      return true;
    }
    // Fusion's fonts and texts: in its asset zone (0x1CA000: a 32-byte header - "FWA1", version 1, its size, the
    // payload's CRC-32, the firmware's build ID - then the payload). A freshly flashed firmware adopts itself as
    // slot 0 and UV Studio writes its assets to zone 0: done here when zone 0 does not already hold them.
    assets() {
      const fw = this.fw, f = this.env.flash.bytes;
      if (!fw.fwa || !fw.buildId) return false;
      const pay = b64(fw.fwa), id = hexBytes(fw.buildId), crc = crc32(pay) >>> 0;
      const hdr = new Uint8Array(32), v = new DataView(hdr.buffer);
      v.setUint32(0, 0x31415746, true); v.setUint16(4, 1, true); v.setUint16(6, 32, true);
      v.setUint32(8, pay.length, true); v.setUint32(12, crc, true); hdr.set(id, 16);
      if (f.subarray(ASSET_ZONE, ASSET_ZONE + 32).every((b, i) => b === hdr[i])) return false;
      f.fill(0xFF, ASSET_ZONE, ASSET_ZONE + 0x4000);
      f.set(hdr, ASSET_ZONE);
      f.set(pay, ASSET_ZONE + 32);
      this.log('flash', `Firmware assets (${pay.length} B) written to the external flash (0x1CA000), as UV Studio does`);
      return true;
    }

    // ---- time ----
    get T() { return this.soc.ms; }
    // Run to radio time `until` (ms) or `budget` instructions; returns the instructions run.
    run(until, budget) {
      if (this.mode === 'error') return 0;
      const cpu = this.soc.cpu, s0 = cpu.steps;
      // (at least a cycle on: `until` a hair past T, rounded, must not leave the page's loop waiting for nothing)
      const stop = Math.max(cpu.cycles + 1, Math.min(Math.ceil(until * (HZ / 1000)), cpu.cycles + budget * 1.3));
      try {
        this.soc.run(stop);
      } catch (e) {
        this.crash(e);
      }
      if (this.flashDirty) { this.flashDirty = false; this.env.flash.changed(); }
      return cpu.steps - s0;
    }
    crash(e) {
      const cpu = this.soc.cpu;
      this.mode = 'error';
      this.message = e instanceof CpuFault || (e && e.name === 'CpuFault') ? 'The firmware crashed: ' + e.message : 'Emulator error: ' + (e && e.message);
      this.fault = { message: this.message, regs: Array.from(cpu.r), pc: cpu.r[15], back: [] };
      this.log('error', this.message);
      if (!(e && (e instanceof CpuFault || e.name === 'CpuFault'))) console.error(e);
    }
    reboot() {                                 // the firmware asked for a reset (AIRCR SYSRESETREQ)
      this.log('power', 'The firmware reset the radio');
      this.soc.boot(this.soc.vtor);
    }
    powerCycle() { return null; }              // (the page makes a new radio: the flash keeps what the firmware saved)

    // ---- keys ----
    press(name) { this.board.keys.clear(); this.board.keys.add(name); }
    release() { this.board.keys.clear(); }

    // ---- what the page shows ----
    get lcd() { return this.board.shown(); }
    get lcdDirty() { return this.board.screenDirty; }
    set lcdDirty(v) { this.board.screenDirty = v; }
    get backlight() { return this.board.backlight > 0; }
    get led() { return this.rf.leds().green; }
    get ledRed() { return this.rf.leds().red; }
    get cpu() { return this.soc.cpu; }
    get unknown() { return new Set([...this.soc.unknown.keys()].map((a) => '0x' + a.toString(16))); }
    tuned() { return this.rf.tuned(); }
    airFreq() { return this.rf.tuned(); }
    squelchOpen() { return this.rf.squelchOpen(); }
    fskReceive(pkt, t) { return this.rf.fskReceive(pkt, t); }
    // the battery: the ADC reading the firmware turns into these volts with its calibration (v = adc * 760 / cal[3])
    setBattery(volts) {
      const f = this.env.flash.bytes, c3 = f[CAL_BATTERY + 6] | (f[CAL_BATTERY + 7] << 8);
      this.battery = volts;
      this.board.battery = Math.max(0, Math.min(4095, Math.round(volts * 100 * (c3 && c3 !== 0xFFFF ? c3 : 2040) / 760)));
    }
    readStr(addr, max) {
      let s = '';
      for (let i = 0; i < max; i++) { const c = this.soc.mem.r8(addr + i); if (!c) break; s += String.fromCharCode(c); }
      return s;
    }

    // ---- the old host's app controls: the firmware launches its apps from its own Apps menu ----
    check() { return null; }
    launch() { this.log('note', 'Apps start from the radio\'s own Apps menu'); }
    exitApp() {}
    resumeLaunch() {}
    drawHost() {}
  }

  root.K1Radio = { K1Radio };
})(typeof globalThis !== 'undefined' ? globalThis : this);
