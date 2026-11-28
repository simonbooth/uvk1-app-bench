// The emulated radio: the F4HWN firmware in the Thumb interpreter, its overlay
// loader (App/apps/app_overlay.c) ported to the host, a behavioural BK4819,
// the external flash with the app slots, and two small host screens (main
// screen, Apps menu) drawn with the firmware's own drawing services.
// Started from App/apps/app_screenshot.py; screens match it pixel for pixel.
(function (root) {
  'use strict';
  const { Memory, Cpu, CpuFault } = root.Thumb;
  const { parseApp, FLAG, LOCAL_MAX } = root.ExtFlash;

  const KEYS = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
                 MENU: 10, UP: 11, DOWN: 12, EXIT: 13, STAR: 14, F: 15, PTT: 16, SIDE2: 17, SIDE1: 18 };
  const KEY_INVALID = 19, KEY_SAVER = 0xFD, KEY_WAKE = 0xFE;

  // app_api_t after its 4-byte prefix (app_api.h, API level 4): [name, is_function].
  const FIELDS = [['fb',0],['display_clear',1],['status_clear',1],['draw_line',1],['draw_rect',1],['print_bold',1],
    ['print_tiny',1],['blit_full',1],['blit_line',1],['blit_status',1],['get_key',1],['delay_ms',1],['play_tone',1],
    ['led',1],['print_normal',1],['print_inverse',1],['display_freq',1],['rssi_dbm',1],['bk_read',1],['bk_write',1],
    ['set_agc',1],['set_af',1],['audio_path',1],['prepare_tone',1],['play_tone_raw',1],['tones_off_rx',1],['rx_freq',1],
    ['cfg_load',1],['cfg_save',1],['draw_battery',1],['battery_sample',1],['backlight_on',1],['backlight_update',1],
    ['audio_scope',1],['status_line',0],['tx_state',1],['tx_set_params',1],['tx_tone',1],['tx_mute',1],['tx_end',1],
    ['tx_carrier',1],['tx_freq',1],['boot_callsign',1],['print_string',1],['fm_enter',1],['fm_exit',1],['fm_set_freq',1],
    ['fm_lo',1],['fm_hi',1],['fm_mute',1],['fm_valid',1],['fm_channels',0],['fm_state',1],['fm_commit',1],['nav_dir',1],
    ['beam_prepare',1],['beam_leave',1],['beam_get',1],['beam_save',1],['beam_send',1],['beam_rx',1],['beam_rx_poll',1],
    ['beam_draw',1],['ticks_ms',1],['rand32',1],['asset_read',1],['idivmod',1],['uidivmod',1],['sys_edition',0],
    ['sys_version',0],['sys_build_date',0],['sys_build_time',0],['sys_build_commit',0],['sys_flash_end',0],
    ['sys_ram_end',0],['sys_battery_voltage',0],['sys_battery_type',0],['sys_battery_percent',1],['sys_storage_read',1],
    ['sys_stack_free_now',1],['sys_stack_free_min',1],['append_i32',1],['af_capture_open',1],['af_capture_sample',1],
    ['af_capture_close',1],['cycles_48mhz',1],['draw_frequency',1],['append_u32',1],['handoff',1],['handoff_read',1],
    ['tx_prepare',1],['serial_read',1],['serial_write',1],['serial_ctl',1],['blit_page',1],['lcd_feed',1],
    ['viewer_update',1],['vfo_stage',1],['mr',1],['tx_power',1],['gps_position',1]];

  // Services the firmware runs itself (they draw or compute); the rest are the host's.
  const REAL = new Set(['display_clear', 'status_clear', 'draw_line', 'draw_rect', 'print_bold', 'print_tiny',
    'print_normal', 'print_inverse', 'display_freq', 'print_string', 'draw_frequency', 'draw_battery',
    'append_i32', 'append_u32', 'idivmod', 'uidivmod', 'sys_battery_percent']);

  const FLASH = 0x08000000, FLASH_SZ = 0x20000, RAM = 0x20000000, RAM_SZ = 0x4000;
  const HOST = 0x20008000, HOST_SZ = 0x8000;
  const OVERLAY_SZ = 0x1000;
  const API = 0x20008000, STUB = 0x20009000, MAGIC = 0x2000A000, SCRATCH = 0x2000B000;
  const SYST_LOAD = 0xE000E014, SYST_VAL = 0xE000E018, SYST_RELOAD = 479999, SYST_READ_MS = 0.03;
  const ADC_BASE = 0x40012400, ADC_SR = 0x00, ADC_SQR3 = 0x38, ADC_DR = 0x50, ADC_SR_EOC = 2;
  const BLIT_PAGE_MS = 1.5, LCD_PAGE = 131;
  const SPI2_SR = 0x40003808, SPI2_DR = 0x4000380C, GPIOA_BSRR = 0x50000018, GPIOA_BRR = 0x50000028;
  const TS_CAL1 = 938, TS_CAL2 = 1126;               // a measured PY32F071 (25 C / 85 C)
  const CYC_START = (0x100000000 - 48000000 * 10);  // cycles_48mhz wraps 10 s after a launch
  const HANDOFF_MAX = 32, HANDOFF_FAST_MS = 300, HANDOFF_FAST_HOPS = 8;
  const JOURNAL_GAP_MS = 2000;
  // The stack the firmware has already used when it calls app_main: an app does not start on an empty
  // stack. From the firmware's build (frames of main 280, the key handlers 40 + 40 + 16 + 32, APP_MenuOpen
  // 248, APP_LaunchOverlay 136): 792 bytes when the app is opened from the Apps menu, 664 at the power-on
  // resume. v25 and earlier started apps at the very top: their "stack free" was 0.7-0.8 KiB too rosy, and
  // KChat 3.0-3.3 ran over the firmware's RAM on radios (from the menu) while the bench showed 476 bytes free.
  // Not counted even so: the firmware's interrupts (up to 176 bytes with USB busy) and the firmware functions
  // the bench stands in for (up to ~64 bytes at an app's deepest point): keep STACK_RESERVE free.
  const ENTRY_DEPTH = 792, STACK_RESERVE = 240;
  const PROF_EVERY = 997;                              // one profiler sample every this many instructions

  function b64(s) {
    if (typeof atob === 'function') {
      const bin = atob(s), out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(s, 'base64'));
  }
  const scaleFreq = (hz) => Math.floor((hz * 1353245 + 65536) / 131072) & 0xFFFF;   // bk4819.c scale_freq
  const bandOf = (f) => f < 13600000 ? 0 : f < 17400000 ? 1 : f < 35000000 ? 2 : f < 40000000 ? 3 :
                        f < 47000000 ? 4 : f < 60000000 ? 5 : 6;

  class Radio {
    // env: { flash, air, audio, sensor(uptimeMs), vfo, channels, listNames, gps(), model, battery, callsign,
    //        blTimeoutS, timing: 'cycles' | 'fixed', instrMs, log(kind, text) }
    constructor(fw, env) {
      this.fw = fw;
      this.env = env;
      this.T = 0;                          // ms since power-on
      this.key = KEY_INVALID;
      this.lcd = new Uint8Array(1024);
      this.lcdDirty = true;
      this.mode = 'main';                  // main | menu | app | error
      this.menuSel = 0;
      this.menuTop = 0;
      this.app = null;                     // the running app (header + run state)
      this.handoffMail = null;             // { slot, msg, from } for the next launch
      this.handoffUnread = false;
      this.resume = null;                  // the journal, survives a power cycle
      this.message = '';
      this.unknown = new Set();
      this.warnings = [];
      this.callCounts = Object.create(null);
      this.xs = 0x2545F491;
      this.backlight = true;
      this.blLast = 0;
      this.saver = false;
      this.led = false;
      this.audioPath = false;
      this.tx = { on: false, carrier: false, toneHz: 0, toneOn: false, muted: true, power: null };
      this.fm = { on: false, freq: 0, band: 0, mute: false, state: [1045, 1045, 0, 0, 0] };
      this.beamVfo = null;
      this.regs = new Uint16Array(128);
      this.fskReset();
      this.minSp = 0xFFFFFFFF;
      this.busyMs = 0;                     // emulated time the CPU spent executing (not in delays)
      this.profile = null;
      this.profLeft = PROF_EVERY;

      const m = this.mem = new Memory();
      const flashRegion = m.map(FLASH, FLASH_SZ);
      m.map(RAM, RAM_SZ);                              // the PY32F071's 16 KiB
      m.map(HOST, HOST_SZ);                            // the host's table, stubs and scratch
      m.map(0x40000000, 0x30000);
      m.map(0x50000000, 0x2000);
      m.map(0xE000E000, 0x1000);
      const sysRegion = m.map(0x1FFF0000, 0x10000);
      this.cpu = new Cpu(m);
      m.w32(SYST_LOAD, SYST_RELOAD);
      const le32 = (v) => new Uint8Array(new Uint32Array([v >>> 0]).buffer);
      m.write(0x1FFF3228, le32(TS_CAL1));               // factory calibration (25 C / 85 C)
      m.write(0x1FFF3230, le32(TS_CAL2));
      m.write(0x1FFF33A8, le32((~TS_CAL1) & 0xFFFF));   // its complemented mirror copies
      m.write(0x1FFF33B0, le32((~TS_CAL2) & 0xFFFF));
      m.readHooks.push([SYST_VAL, SYST_VAL + 3, () => this.onSystick()]);
      m.readHooks.push([ADC_BASE, ADC_BASE + ADC_DR + 3, (a) => this.onAdc(a)]);
      // SPI2 and the PY25Q16 behind it (CS on PA3), for apps that talk to the flash directly.
      m.readHooks.push([SPI2_SR, SPI2_SR + 3, () => m.w32(SPI2_SR, 3)]);           // TXE | RXNE
      m.readHooks.push([SPI2_DR, SPI2_DR + 3, () => m.w32(SPI2_DR, this.spi.out)]);
      m.writeHooks.push([SPI2_DR, SPI2_DR + 3, (a, n, v) => this.spiByte(v & 0xFF)]);
      m.writeHooks.push([GPIOA_BSRR, GPIOA_BSRR + 3, (a, n, v) => { if (v & 8) this.spiCs(false); }]);
      m.writeHooks.push([GPIOA_BRR, GPIOA_BRR + 3, (a, n, v) => { if (v & 8) this.spiCs(true); }]);
      this.spi = { sel: false, buf: [], out: 0xFF, wel: false };

      for (const [addr, data] of fw.segments) m.write(addr, b64(data));
      this.fwa = b64(fw.fwa || '');
      this.fwaAddr = fw.fwa_addr;
      const sym = this.sym = fw.sym;
      this.vma = sym.__mb_workspace_start;
      this.estack = sym._estack || (RAM + 0x4000);

      this.patched = new Map();
      for (const name of ['FW_ASSETS_Read', 'FW_ASSETS_ReadStr']) {
        if (sym[name] !== undefined) {
          const a = sym[name] & ~1;
          m.write(a, new Uint8Array([0x70, 0x47]));    // bx lr
          this.patched.set(a, name);
        }
      }

      // The stubbed copy of the firmware's app_api table.
      const table = sym.app_api;
      this.abi = m.r8(table);
      this.apiLevel = m.r8(table + 1);
      const size = m.r16(table + 2), n = Math.max(0, (size - 4) >> 2);
      m.w32(API, m.r32(table));
      this.stubs = new Map();
      this.services = {};
      for (let i = 0; i < n; i++) {
        const [name, isFn] = FIELDS[i] || ['service_' + i, 1];
        let ptr = m.r32(table + 4 + 4 * i);
        this.services[name] = ptr;
        if (name === 'fb') this.fb = ptr;
        else if (name === 'status_line') this.sl = ptr;
        if (isFn && ptr && !REAL.has(name)) {
          const a = STUB + 4 * i;
          m.w32(a, 0xBF004770);                        // bx lr; nop
          this.stubs.set(a, name);
          ptr = a | 1;
        }
        m.w32(API + 4 + 4 * i, ptr);
      }
      this.stubEnd = STUB + 4 * n;
      // How often the running app uses each service: calls into the host's stubs and
      // into the firmware's own functions are counted as they happen; a data field
      // counts the times its pointer is read from the table.
      this.uses = new Uint32Array(n);
      this.realIdx = new Map();
      this.stubIdx = new Map();
      FIELDS.slice(0, n).forEach(([name, isFn], i) => {
        const ptr = this.services[name];
        if (!isFn || !ptr) return;
        if (REAL.has(name)) this.realIdx.set(ptr & ~1, i); else this.stubIdx.set(STUB + 4 * i, i);
      });
      const dataIdx = new Set(FIELDS.slice(0, n).map(([, isFn], i) => isFn ? -1 : i));
      m.readHooks.push([API + 4, API + 3 + 4 * n, (a) => { const i = (a - API - 4) >> 2; if (this.app && dataIdx.has(i)) this.uses[i]++; }]);
      this.ramEnd = this.services.sys_ram_end || RAM;    // _ebss: below it is the firmware's .bss
      flashRegion.readonly = true;                     // set only now: the host patches came first
      sysRegion.readonly = true;
      // What the firmware offers (app_overlay.c APP_AVAILABLE_CAPS), read from its table.
      const S = this.services;
      this.caps = 0x20 | (S.fm_enter ? 0x01 : 0) | (S.beam_prepare ? 0x10 : 0) | (S.sys_edition ? 0x08 : 0) | (S.serial_read ? 0x40 : 0);
      this.uptime0 = env.uptime0 || 0;                 // how long the radio was on before: fixed at power-on
      this.serviceCount = n;
      m.w32(MAGIC, 0xBF00BF00);
      this.setBattery(env.battery || 7.9);
      this.regs[0x38] = env.vfo.rx & 0xFFFF;
      this.regs[0x39] = env.vfo.rx >>> 16;
      if (!env.compat) this.drawHost();
    }

    // ---- small helpers ----
    log(kind, text) { if (this.env.log) this.env.log(kind, text); }
    ret(v) { this.cpu.r[0] = v >>> 0; }
    tick(ms) { this.T += ms; }
    ticksMs() { const t = Math.floor(this.T + this.uptime0); return (t - t % 10) >>> 0; }
    // app_read_validated_header, then app_launch's checks, with the Apps menu's words.
    check(h) {
      if (h.hdrVersion !== 1) return 'No app';
      if (h.abiMajor !== this.abi || h.apiMin === 0 || h.apiMin > this.apiLevel)
        return h.apiMin === 0 || h.abiMajor < this.abi ? 'Update app' : 'Update firmware';
      if (h.caps & ~this.caps) return 'Not supported';
      if (h.codeSize < 2 || h.entry > h.codeSize - 2 || (h.entry & 1) || h.assetSize > 0xF00) return 'Update app';
      return null;
    }
    valid(h) { return !!h && !this.check(h) && h.vma === this.vma; }
    appT() { return this.app ? this.T - this.app.t0 : 0; }
    tuned() { return (this.regs[0x38] | (this.regs[0x39] << 16)) >>> 0 || this.env.vfo.rx; }
    // the TX frequency: the VFO's (reversed, it swaps with RX), or Beam's channel while it runs
    txFreq() {
      const v = this.beamVfo || this.env.vfo;
      return v.reverse ? v.rx : v.rx + (v.txOffset || 0);
    }
    // Where the BK4819 transmits: its frequency registers. tx_set_params / tx_prepare
    // load the TX frequency into them (RADIO_SetTxParameters); an app may then retune.
    airFreq() { return this.tx.carrier || this.tx.on ? this.tuned() : this.txFreq(); }
    tuneTo(f) { this.regs[0x38] = f & 0xFFFF; this.regs[0x39] = f >>> 16; }
    rxVfo() { return this.beamVfo || this.env.vfo; }
    page(p) {
      const src = p === 0 ? this.sl : this.fb + 128 * (p - 1);
      this.lcd.set(this.mem.read(src, 128), p * 128);
      this.lcdDirty = true;
    }
    readStr(addr, max) {
      let s = '';
      for (let i = 0; i < max; i++) { const c = this.mem.r8(addr + i); if (!c) break; s += String.fromCharCode(c); }
      return s;
    }
    setBattery(volts) {
      this.battery = volts;
      const s = this.sym, cv = Math.round(volts * 100);
      if (s.gBatteryVoltageAverage !== undefined) this.mem.w16(s.gBatteryVoltageAverage, cv);
      let level = cv < 630 ? 0 : cv < 680 ? 1 : cv < 720 ? 2 : cv < 750 ? 3 : cv < 780 ? 4 : cv <= 850 ? 5 : 7;
      if (s.gBatteryDisplayLevel !== undefined) this.mem.w8(s.gBatteryDisplayLevel, level);
      if (s.gSetting_battery_text !== undefined) this.mem.w8(s.gSetting_battery_text, 2);
      this.batteryLevel = level;
    }

    // Call a firmware function from the host (only while no app runs).
    callFw(addr, args) {
      const cpu = this.cpu, R = cpu.r;
      const saved = R.slice();
      args.slice(0, 4).forEach((a, i) => { R[i] = a >>> 0; });
      // below the app's own frames when an app is running; arguments 5+ on the stack (AAPCS)
      const sp = this.app ? ((R[13] - 128) & ~7) >>> 0 : this.estack - 64;
      args.slice(4).forEach((a, i) => this.mem.w32(sp + 4 * i, a >>> 0));
      R[13] = sp;
      R[14] = MAGIC | 1;
      R[15] = addr & ~1;
      let n = 0;
      try {
        while (R[15] !== MAGIC && n < 5e6) {
          if (this.patched.has(R[15])) this.onPatched(this.patched.get(R[15]));
          cpu.step();
          n++;
        }
      } catch (e) {
        this.log('error', 'The firmware failed while drawing a host screen: ' + (e.message || e));
      }
      R.set(saved);
    }
    str(s, at) {
      const d = new Uint8Array(s.length + 1);
      for (let i = 0; i < s.length; i++) d[i] = s.charCodeAt(i) & 0x7F;
      this.mem.write(at, d);
      return at;
    }

    // ---- host screens: main screen and the Apps menu ----
    drawHost() {
      const S = this.services;
      if (!S.display_clear) return;
      this.callFw(S.display_clear, []);
      this.callFw(S.status_clear, []);
      if (S.draw_battery) this.callFw(S.draw_battery, []);
      if (this.mode === 'main') {
        if (S.draw_frequency) this.callFw(S.draw_frequency, [this.env.vfo.rx, 20, 1]);
        const v = this.env.vfo, T = root.RadioTones, mods = ['FM', 'AM', 'USB'];
        let info = (mods[v.modulation || 0] || 'FM') + (v.bandwidth ? ' N' : ' W');
        if (T && v.rxCodeType) info += ' R' + T.toneName(v.rxCodeType, v.rxCode || 0);
        if (T && v.txCodeType) info += ' T' + T.toneName(v.txCodeType, v.txCode || 0);
        if (v.txOffset && !v.reverse) info += v.txOffset > 0 ? ' +' : ' -';
        if (v.reverse) info += ' R';
        this.callFw(S.print_normal, [this.str(info, SCRATCH), 0, 127, 4]);
        this.callFw(S.print_normal, [this.str('MENU: APPS', SCRATCH), 0, 127, 6]);
      } else if (this.mode === 'menu') {
        const apps = this.env.flash.apps();
        this.menuApps = apps;
        const title = 'APPS ' + apps.length + '/64';
        this.callFw(S.print_inverse, [this.str(title, SCRATCH), 1, 0, 1, 1, 1 + 4 * title.length + 1]);
        if (!apps.length) {
          this.callFw(S.print_normal, [this.str('NO APPS', SCRATCH), 0, 127, 3]);
          this.callFw(S.print_normal, [this.str('INSTALL ONE', SCRATCH), 0, 127, 4]);
        } else {
          this.menuSel = Math.max(0, Math.min(this.menuSel, apps.length - 1));
          if (this.menuSel < this.menuTop) this.menuTop = this.menuSel;
          if (this.menuSel > this.menuTop + 6) this.menuTop = this.menuSel - 6;
          for (let i = 0; i < 7 && this.menuTop + i < apps.length; i++) {
            const k = this.menuTop + i, a = apps[k];
            const label = String(k + 1).padStart(2, ' ') + ' ' + a.name.toUpperCase().slice(0, 13);
            const sp = this.str(label, SCRATCH);
            this.callFw(S.print_normal, [sp, 2, 0, i]);
            if (k === this.menuSel) {
              const fbLine = this.fb + 128 * i;
              const row = this.mem.read(fbLine, 128);
              for (let x = 0; x < 128; x++) row[x] ^= 0xFF;
              this.mem.write(fbLine, row);
            }
          }
        }
      } else if (this.mode === 'error') {
        this.callFw(S.print_normal, [this.str('APP ERROR', SCRATCH), 0, 127, 2]);
        this.callFw(S.print_normal, [this.str(this.message.toUpperCase().slice(0, 18), SCRATCH), 0, 127, 4]);
        this.callFw(S.print_normal, [this.str('EXIT: MENU', SCRATCH), 0, 127, 6]);
      }
      for (let p = 0; p < 8; p++) this.page(p);
    }

    hostKey(k) {
      if (this.mode === 'main') {
        if (k === KEYS.MENU) { this.mode = 'menu'; this.drawHost(); }
      } else if (this.mode === 'menu') {
        const n = (this.menuApps || []).length;
        if (k === KEYS.UP && n) this.menuSel = (this.menuSel + n - 1) % n;
        else if (k === KEYS.DOWN && n) this.menuSel = (this.menuSel + 1) % n;
        else if (k >= 1 && k <= 9 && k <= n) { this.menuSel = k - 1; this.drawHost(); this.launch(this.menuApps[k - 1].slot); return; }
        else if (k === KEYS.MENU && n) { this.launch(this.menuApps[this.menuSel].slot); return; }
        else if (k === KEYS.EXIT) this.mode = 'main';
        this.drawHost();
      } else if (this.mode === 'error') {
        if (k === KEYS.EXIT || k === KEYS.MENU) { this.mode = 'menu'; this.drawHost(); }
      }
    }

    // the least stack left so far in this run (bytes above the firmware's RAM), or null
    stackFree() { return this.minSp === 0xFFFFFFFF ? null : this.minSp - this.ramEnd; }

    // ---- the loader (app_launch / APP_LaunchOverlay) ----
    launch(slot, chain) {
      const flash = this.env.flash;
      const h = flash.header(slot);
      if (!h) return this.fail('No app');
      const why = this.check(h);
      if (why) return this.fail(why);
      if (h.vma !== this.vma) return this.fail('Update app');           // APP_ERR_VMA
      if (flash.verify(h)) return this.fail('Reinstall app');          // APP_ERR_CRC
      const m = this.mem;
      this.regs[0x43] = this.bw43();                    // the VFO's filter, as RADIO_SetupRegisters left it
      m.write(this.vma, new Uint8Array(OVERLAY_SZ));
      m.write(this.vma, flash.code(h));
      const proxy = flash.proxyOf(h, (t) => !this.check(t));
      this.app = {
        h, slot, t0: this.T, proxy, cfg: null, journal: null, journalT: -1e9, journalPending: false,
        cycBase: CYC_START - Math.floor(this.T * 48000) % 0x100000000, pending: null, afc: false,
        chain: chain || { hops: 0 },
      };
      this.handoffMail = null;                         // the last handoff() call wins
      if (!chain) this.handoffUnread = false;          // a menu launch carries no message
      this.resume = { slot, cfg: null, mail: this.handoffUnread ? this.lastMail : null };
      this.saver = false;
      this.backlight = true;
      this.blLast = this.T;
      this.regs[0x38] = this.env.vfo.rx & 0xFFFF;      // RADIO_SetupRegisters
      this.regs[0x39] = this.env.vfo.rx >>> 16;
      this.tx = { on: false, carrier: false, toneHz: 0, toneOn: false, muted: true, power: null };
      this.audioPath = false;
      this.minSp = 0xFFFFFFFF;
      this.beamVfo = null;
      this.fskReset();
      const cpu = this.cpu;
      cpu.r.fill(0);
      cpu.r[13] = (this.estack - (this.env.stackDepth === undefined ? ENTRY_DEPTH : this.env.stackDepth)) & ~7;   // as the firmware
                                                       // calls it (env.stackDepth: 0 an empty stack, 664 the resume)
      cpu.r[0] = API;
      cpu.r[14] = MAGIC | 1;
      cpu.r[15] = (this.vma + h.entry) & ~1;
      this.mode = 'app';
      this.fault = null;
      this.error = null;
      this.unknown.clear();
      this.callCounts = Object.create(null);
      this.uses.fill(0);
      this.wasInApp = true;
      // app_rng_mix: the firmware folds RSSI noise, the SysTick phase of the key press and
      // the 10 ms counter into rand32's state at each launch, so two radios never share a
      // sequence (apps use it to spread their replies). The tests keep it fixed.
      if (!this.env.compat) {
        this.xs = (this.xs ^ ((this.regs[0x67] & 0x1FF) << 16) ^ Math.floor(Math.random() * 48000) ^ Math.floor(this.T / 10)) >>> 0;
        if (!this.xs) this.xs = 0x2545F491;
      }
      if (this.profile) this.profile.clear();          // a profile belongs to one app run
      this.log('launch', `${h.name} ${h.version} started from slot ${slot + 1}`);
      this.soundChanged();
      return true;
    }
    fail(msg) {
      this.message = msg;
      this.mode = 'error';
      this.app = null;
      this.log('error', msg);
      this.drawHost();
      return false;
    }

    // After app_main returns: commit, then a hand-off or the menu.
    finish(reason) {
      const a = this.app, flash = this.env.flash;
      const free = this.stackFree();
      if (free !== null && free < STACK_RESERVE) this.log('stack', `${a.h.name}: only ${free} bytes of stack were left at its deepest (keep ${STACK_RESERVE} for the firmware's interrupts)`);
      this.app = null;
      if (this.env.serial && this.env.serial.release) this.env.serial.release();
      this.beamVfo = null;
      this.fskReset();
      this.tx = { on: false, carrier: false, toneHz: 0, toneOn: false, muted: true, power: null };
      this.fm.on = false;
      this.audioPath = false;
      this.soundChanged();
      if (reason !== 'fault') {
        if (a.h.flags & FLAG.SAVE_SCREEN) {
          const scr = new Uint8Array(1024);
          scr.set(this.mem.read(this.sl, 128), 0);
          scr.set(this.mem.read(this.fb, 896), 128);
          flash.saveScreen(a.h, scr);
        }
        if (a.pending) this.commitPending(a.pending);
        if (a.cfg) flash.cfgCommit(a.h, a.proxy, a.cfg);
      }
      this.resume = null;
      const ran = this.T - a.t0;
      this.log('exit', `${a.h.name} ${reason === 'fault' ? 'stopped' : 'returned'} after ${(ran / 1000).toFixed(1)} s`);
      if (reason === 'fault') {
        const f = this.fault, what = (this.error || 'Fault').split(' at ')[0];
        return this.fail(f && f.inApp ? `${what} +${f.appOffset.toString(16).toUpperCase()}` : what);
      }
      if (this.handoffMail) {
        const mail = this.handoffMail;
        this.handoffMail = null;
        const hops = ran < HANDOFF_FAST_MS ? a.chain.hops + 1 : 0;
        if (hops >= HANDOFF_FAST_HOPS) { this.log('handoff', 'Hand-off chain stopped: 8 fast hops'); return this.toMenu(a); }
        this.lastMail = mail;
        this.handoffUnread = true;
        this.log('handoff', `${a.h.name} hands off to ${mail.name}` + (mail.msg.length ? ` with ${mail.msg.length} bytes` : ''));
        this.pendingLaunch = { slot: mail.slot, chain: { hops, mail: true }, stable: 0, exitHeld: 0 };
        this.mode = 'wait';
        return;
      }
      this.toMenu(a);
    }
    toMenu(a) {
      this.handoffUnread = false;
      this.mode = (a.h.flags & FLAG.EXIT_TO_MAIN) || (a.pending && a.pending.kind !== 'beam') ? 'main' : 'menu';
      this.drawHost();
    }
    commitPending(p) {
      const env = this.env;
      if (p.kind === 'vfo') { Object.assign(env.vfo, p.ch); this.log('vfo', 'VFO set to ' + (p.ch.rx / 100000).toFixed(5) + ' MHz'); }
      else if (p.kind === 'mr') {
        const c = env.channels.find((x) => x.index === p.index);
        if (c) { Object.assign(env.vfo, c.ch || {}, { rx: c.freq, name: c.name }); this.log('vfo', `Memory ${p.index + 1} selected`); }
      } else if (p.kind === 'beam') {
        env.channels.push({ index: p.index, freq: p.ch.rx, name: p.ch.name, list: p.ch.scanlist || 0, ch: p.ch });
        env.channels.sort((x, y) => x.index - y.index);
        this.log('vfo', `Channel saved to memory ${p.index + 1}`);
      }
      if (env.onChannels) env.onChannels();
    }

    // Power switch: the journal brings the app back with its last logged config.
    powerCycle() {
      const r = this.resume;
      if (this.app) {
        const a = this.app;
        if (a.journal) this.env.flash.cfgCommit(a.h, a.proxy, a.journal);
        this.log('power', `Switched off inside ${a.h.name}` + (a.journalPending ? ' (the last setting change was not logged yet)' : ''));
      } else this.log('power', 'Switched off');
      this.app = null;
      return r ? { slot: r.slot, mail: r.mail } : null;
    }

    // ---- peripherals ----
    onSystick() {
      this.tick(SYST_READ_MS);
      this.mem.w32(SYST_VAL, SYST_RELOAD - Math.floor(this.T * 48000) % (SYST_RELOAD + 1));
    }
    peek32(a) { const r = this.mem.find(a >>> 0); return r.view.getUint32(a - r.base, true); }
    onAdc(addr) {
      const m = this.mem;
      if (addr - ADC_BASE === ADC_SR) { m.w32(addr, ADC_SR_EOC); return; }
      if (addr - ADC_BASE !== ADC_DR) return;
      this.tick(0.005);
      const ch = this.peek32(ADC_BASE + ADC_SQR3) & 0x1F;
      let v;
      if (ch === 16 && !this.env.compat) {
        const s = this.env.sensor ? this.env.sensor(this.T + this.uptime0) : { chip: 25 };
        v = Math.round(TS_CAL1 + (s.chip - 25) * (TS_CAL2 - TS_CAL1) / 60 + (s.noise ? gauss() * s.noise : 0));
      } else if (ch === 17 && !this.env.compat) {
        v = Math.round(1200 * 4095 / 3300);
      } else {
        v = this.audioSample();
      }
      m.w32(addr, Math.max(0, Math.min(4095, v)));
    }
    squelchOpen() {
      const air = this.env.air;
      if (this.env.compat || !air.onChannel) return air.squelch(this.tuned(), this.T, this.appT());
      air.rxBw = this.rxVfo().bandwidth ? 625 : 1250;
      air.rxMod = this.rxVfo().modulation || 0;
      if (!air.squelch(this.tuned(), this.T, this.appT())) return false;
      const v = this.rxVfo();
      if (!v.rxCodeType) return true;
      const c = air.onChannel(this.tuned(), this.T);
      return !!c && (c.s.toneType || 0) === v.rxCodeType && (c.s.toneCode || 0) === v.rxCode;
    }
    rssiRaw() { return Math.max(0, Math.min(511, Math.round((this.rssi() + 160) * 2))); }
    rxFilter() { if (!this.env.compat) { const v = this.rxVfo(); this.env.air.rxBw = v.bandwidth ? 625 : 1250; this.env.air.rxMod = v.modulation || 0; } }
    audioSample() { this.rxFilter(); return this.env.air.sample(this.tuned(), this.T, this.appT()); }
    rssi() { this.rxFilter(); return this.env.air.rssi(this.tuned(), this.T, this.appT()); }

    onPatched(name) {
      const R = this.cpu.r;
      let src, dst, n;
      if (name === 'FW_ASSETS_Read') { src = R[0]; dst = R[1]; n = R[2]; }
      else { dst = R[0]; src = R[1]; n = R[2]; }
      const o = src - this.fwaAddr, d = new Uint8Array(n);
      if (o >= 0 && o < this.fwa.length) d.set(this.fwa.subarray(o, Math.min(o + n, this.fwa.length)));
      if (name === 'FW_ASSETS_ReadStr' && n) d[n - 1] = 0;
      this.mem.write(dst, d);
    }

    // ---- PY25Q16 on SPI2: read, fast read, security registers, ID, status, program, erase ----
    spiCs(selected) {
      const s = this.spi;
      if (!selected && s.sel) this.spiEnd();
      s.sel = selected;
      s.buf = [];
      s.out = 0xFF;
    }
    spiByte(b) {
      const s = this.spi, f = this.env.flash;
      if (!s.sel) { s.out = 0xFF; return; }
      s.buf.push(b);
      const k = s.buf.length, cmd = s.buf[0];
      const addr = () => (s.buf[1] << 16 | s.buf[2] << 8 | s.buf[3]) >>> 0;
      let out = 0xFF;
      if (cmd === 0x03 && k > 4) out = f.read(addr() + k - 5, 1)[0];
      else if (cmd === 0x0B && k > 5) out = f.read(addr() + k - 6, 1)[0];
      else if (cmd === 0x48 && k > 5) {
        const a0 = addr() + k - 6, reg = (a0 >> 12) & 3, off = a0 & 0x3FF;
        out = reg >= 1 && reg <= 3 ? f.security[(reg - 1) * 0x400 + off] : 0xFF;
      } else if (cmd === 0x9F && k > 1) out = [0x85, 0x60, 0x15][(k - 2) % 3];
      else if ((cmd === 0x05 || cmd === 0x35) && k > 1) out = cmd === 0x05 ? (s.wel ? 2 : 0) : 0;
      else if (cmd === 0x06 && k === 1) s.wel = true;
      else if (cmd === 0x04 && k === 1) s.wel = false;
      s.out = out;
    }
    spiEnd() {
      const s = this.spi, f = this.env.flash, b = s.buf;
      if (!s.wel || !b.length) return;
      const addr = (b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
      if (b[0] === 0x02 && b.length > 4) {                  // page program: bits only go 1 -> 0
        for (let i = 4; i < b.length; i++) {
          const a = (addr & ~0xFF) | ((addr + i - 4) & 0xFF);
          if (a < f.bytes.length) f.bytes[a] &= b[i];
        }
        this.log('flash', `App programmed ${b.length - 4} bytes at 0x${addr.toString(16)} of the external flash`);
      } else if (b[0] === 0x20 && b.length >= 4) {
        f.bytes.fill(0xFF, addr & ~0xFFF, (addr & ~0xFFF) + 0x1000);
        this.log('flash', `App erased the 4 KiB sector at 0x${(addr & ~0xFFF).toString(16)} of the external flash`);
      } else return;
      s.wel = false;
      f.changed();
    }

    // ---- the BK4819 FSK modem (REG_58-5F, interrupts in REG_02 / REG_3F / REG_0C) ----
    // As BK4819_SendFSKData and BK4819_PrepareFSKReceive drive it: TX words into the
    // REG_5F FIFO, REG_59 bit 11 sends them; received words come out of REG_5F, with
    // FIFO-almost-full and RX-finished interrupts. A packet goes to the other radios
    // on the air, which receive it when tuned there with the same FSK settings.
    fskReset() {
      this.fsk = { tx: [], rx: [], queue: [], cur: 0, events: [], crcErr: false };
      if (this.regs) { this.regs[0x02] = 0; }
    }
    // REG_43 as BK4819_SetFilterBandwidth writes it for the VFO (wide 25 kHz, narrow 12.5 kHz)
    bw43() { return this.rxVfo().bandwidth ? 0x3448 : 0x3428; }
    fskCfg() {
      const r = this.regs;
      return { mode: r[0x58] & 0xFFF0, crc: r[0x5C], len: r[0x5D] >> 8, sync: [r[0x5A], r[0x5B]], scramble: (r[0x59] >> 13) & 1, sl: (r[0x59] >> 3) & 1 };
    }
    fskBaud() { const m = (this.regs[0x58] >> 13) & 7; return m === 2 || m === 4 ? 2400 : 1200; }
    fskIrq(flags) {
      const f = flags & this.regs[0x3F];
      if (f) this.fsk.queue.push(f);
    }
    noiseDraw() {                                      // the noise's own xorshift32: 0 <= x < 1
      let x = this.fsk.noiseRng; x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
      this.fsk.noiseRng = x; return x / 4294967296;
    }
    fskRun() {                                         // what is due by now
      // FSK noise (env.fskNoise: mean ms between): on a real radio noise now and then matches the
      // sync word - a sync IRQ, a few garbage words, and no end. Apps must re-arm on their own.
      // The moments come from the radio's own generator (seeded by its callsign) on the time axis:
      // the same in every run, whatever the app's code does between them.
      if (this.env.fskNoise && this.fsk.noiseNext === undefined) {
        let h = 2166136261; for (const c of String(this.env.callsign || 'X')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        this.fsk.noiseRng = h >>> 0 || 1;
        this.fsk.noiseNext = this.T + this.noiseDraw() * this.env.fskNoise * 2;
      }
      if (this.env.fskNoise && this.T >= this.fsk.noiseNext) {
        this.fsk.noiseNext += Math.max(20, -Math.log(1 - this.noiseDraw()) * this.env.fskNoise);   // exponential gaps, the mean fskNoise
        const busy = this.fskWindows().some((w) => w.start <= this.T + 60 && w.end >= this.T);   // a real frame holds the sync
        if (this.mode === 'app' && (this.regs[0x58] & 1) && (this.regs[0x59] & 0x1000) && !this.tx.carrier && !busy) {
          const list = [{ T: this.T, irq: 0x0002 }];
          for (let i = 1; i <= 4; i++) list.push({ T: this.T + i * 13.3, word: (this.noiseDraw() * 65536) & 0xFFFF });
          list.push({ T: this.T + 53.5, irq: 0x1000 });
          this.fskSchedule(list);
          this.log('fsk', 'FSK noise: a false sync, no end');
        }
      }
      const ev = this.fsk.events;
      while (ev.length && ev[0].T <= this.T) {
        const e = ev.shift();
        if (e.word !== undefined) {
          // the RX FIFO holds 8 words (assumed, as the BK4819's 16-byte FIFO): an app that reads it
          // too late (drawing while a frame comes in, say) loses words and the frame
          if (this.fsk.rx.length >= 8) {
            if (!this.fsk.overflow) this.log('fsk', 'FSK RX FIFO overflow: the app read too late, the frame is lost');
            this.fsk.overflow = true;
          } else this.fsk.rx.push(e.word);
        }
        if (e.irq & 0x0002) this.fsk.overflow = false;
        if (e.irq) this.fskIrq(e.irq);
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
      const f = this.fsk, words = f.tx.splice(0), cfg = this.fskCfg();
      const bytes = ((this.regs[0x59] >> 4) & 15) + 1 + (cfg.sl ? 4 : 2) + words.length * 2 + (cfg.crc ? 2 : 0);
      const ms = bytes * 8 * 1000 / this.fskBaud();
      this.fskSchedule([{ T: this.T + ms, irq: 0x8000 }]);           // TX finished
      if (!this.tx.carrier) { this.log('note', 'An FSK packet was sent with the PA off: nobody hears it'); return; }
      this.log('fsk', `FSK packet of ${words.length} words sent on ${(this.airFreq() / 100000).toFixed(5)} MHz (${ms.toFixed(0)} ms)`);
      // a radio cannot receive while it transmits: what it was receiving is lost
      this.fskDeaf(this.T, this.T + ms);
      // the level the others hear: the app's TX power if it set one, else the VFO's (roughly 4 dB a step)
      const pw = this.tx.power !== null && this.tx.power !== undefined ? this.tx.power : (this.rxVfo().power === undefined ? 5 : this.rxVfo().power);
      const level = -80 + 4 * pw;
      if (this.env.air.fsk) this.env.air.fsk({ T: this.T, freq: this.airFreq(), words, cfg, ms, level, bw43: this.regs[0x43] & 0x70, preMs: (bytes - words.length * 2 - (cfg.crc ? 2 : 0)) * 8 * 1000 / this.fskBaud() });
    }
    // Packets being received (their time on the air), for collisions and half duplex.
    fskWindows() {
      const f = this.fsk;
      f.wins = (f.wins || []).filter((w) => w.end > this.T - 2000);
      return f.wins;
    }
    // Spoil a packet already scheduled: random bits, CRC error at the end (FSK cannot
    // separate two packets on one frequency; neither is read correctly).
    fskSpoil(w) {
      if (w.spoilt) return;
      w.spoilt = true;
      for (const e of this.fsk.events) if (e.pid === w.id) {
        if (e.word !== undefined) e.word = (e.word ^ (Math.random() * 65536)) & 0xFFFF;
        if (e.crc !== undefined) e.crc = true;
      }
      this.log('fsk', 'FSK collision: two packets at once on ' + (w.freq / 100000).toFixed(5) + ' MHz, both spoilt');
    }
    fskDeaf(a, b) {                                    // transmitting from a to b: receptions in that time are lost
      for (const w of this.fskWindows()) if (w.start < b && a < w.end) {
        this.fsk.events = this.fsk.events.filter((e) => e.pid !== w.id || e.T < a);
        w.end = Math.min(w.end, a);
      }
    }
    // A packet from another radio, starting at local time t0.
    fskReceive(pkt, t0) {
      if (this.mode !== 'app' || !(this.regs[0x58] & 1) || !(this.regs[0x59] & 0x1000)) return false;
      const bw = (this.rxVfo().bandwidth ? 625 : 1250);
      if (Math.abs(this.tuned() - pkt.freq) > bw / 2) return false;
      const me = this.fskCfg(), them = pkt.cfg;
      if (me.mode !== them.mode || me.len !== them.len || me.sync[0] !== them.sync[0] || me.sync[1] !== them.sync[1] || me.sl !== them.sl) return false;
      const scrambleOk = me.scramble === them.scramble, words = pkt.words.slice(0, (me.len + 1) >> 1);
      const per = 16 * 1000 / this.fskBaud(), thr = (this.regs[0x5E] & 0xFF) || 4;
      if (this.tx.carrier) return false;                // transmitting: deaf
      const start = Math.max(t0, this.T), T0 = start + pkt.preMs;
      const end = T0 + (words.length + (me.crc ? 1 : 0)) * per;
      const id = (this.fsk.nextId = (this.fsk.nextId || 0) + 1), lvl = pkt.level === undefined ? -60 : pkt.level;
      // Collisions: another packet on the air at the same time. FM capture lets a signal
      // 10 dB stronger than the other through; otherwise neither is read correctly.
      let spoilt = false;
      // REG_43 (the filter and the TX deviation) set wider on the sender than on the receiver, a
      // 25 kHz deviation into a 12.5 kHz filter: on a real radio the frame comes through distorted
      // most of the time (KChat 1.2 and earlier sent with the VFO's filter, received narrow)
      if (pkt.bw43 !== undefined && pkt.bw43 < (this.regs[0x43] & 0x70) && Math.random() < 0.7) {
        spoilt = true;
        this.log('fsk', 'FSK frame distorted: the sender\'s REG_43 filter is wider than the receiver\'s');
      }
      for (const w of this.fskWindows()) if (w.end > start && w.start < end) {
        if (lvl >= w.lvl + 10) this.fskSpoil(w);
        else if (w.lvl >= lvl + 10) { this.log('fsk', 'FSK packet lost under a stronger one'); return false; }
        else { this.fskSpoil(w); spoilt = true; }
      }
      this.fskWindows().push({ id, start, end, lvl, freq: pkt.freq, spoilt });
      // Two at once, neither stronger: the receiver stays locked on the frame it found first and
      // reads it garbled; the later one's words never reach the FIFO (only one stream is decoded)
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
      // The BK4819's CRC check (REG_0B bit 4) only fits the 72-byte Aircopy frame: on a real radio
      // it reports an error on good frames of any other length (seen with KChat, GMessenger).
      const crcOn = (me.crc & 0x40) !== 0, crcBad = crcOn && me.len !== 71;
      list.push({ T: end, crc: spoilt || !scrambleOk || me.crc !== them.crc || crcBad, pid: id }, { T: end + 0.01, irq: 0x2000, pid: id });
      this.fskSchedule(list);
      this.log('fsk', `FSK packet of ${words.length} words received on ${(pkt.freq / 100000).toFixed(5)} MHz` + (spoilt ? ' (collision: spoilt)' : ''));
      return true;
    }

    // ---- BK4819: the registers apps use ----
    bkRead(reg) {
      this.fskRun();
      if (!this.env.compat) {
        if (reg === 0x02) return this.fsk.cur;
        if (reg === 0x5F) return this.fsk.rx.length ? this.fsk.rx.shift() : 0;
        if (reg === 0x0B) return (this.regs[0x0B] & ~0x10) | (this.fsk.crcErr ? 0x10 : 0);
      }
      if (this.env.compat) {                        // app_screenshot.py: stored values, squelch from the air
        if (reg === 0x0C && this.env.air.squelch(this.tuned(), this.T, this.appT())) return this.regs[0x0C] | 2;
        return this.regs[reg];
      }
      switch (reg) {
        case 0x67: return (this.regs[0x67] & ~0x1FF) | this.rssiRaw();   // RSSI: (dBm + 160) * 2, 9 bits
        case 0x0C: {                                  // bit 0: an interrupt waits; bit 1: squelch open
          const open = this.squelchOpen();
          return (this.regs[0x0C] & ~3) | (open ? 2 : 0) | (this.fsk.queue.length ? 1 : 0);
        }
        case 0x65: {                                  // noise indicator, low on a signal
          const s = this.rssi();
          return Math.max(0, Math.min(127, Math.round(80 - (s + 120) * 1.5)));
        }
        case 0x63: {                                  // glitch indicator
          const s = this.rssi();
          return Math.max(0, Math.min(255, Math.round(120 - (s + 120) * 3)));
        }
        default: return this.regs[reg & 0x7F];
      }
    }
    bkWrite(reg, v) {
      reg &= 0x7F;
      const fifo = !this.env.compat && (reg === 0x5F || reg === 0x02);      // FIFO and interrupt latch, not registers
      if (!fifo) this.regs[reg] = v;
      if (!this.env.compat) { this.fskRun(); this.fskWrite(reg, v); }
      if (fifo) return;
      if (reg === 0x71 || reg === 0x70 || reg === 0x30 || reg === 0x50 || ((reg === 0x38 || reg === 0x39) && this.tx.carrier)) this.soundChanged();
    }
    // What the BK4819 makes audible: tone 1 (REG_70 bit 15, REG_71 Hz * 10.32444).
    toneHz() { return Math.round(this.regs[0x71] * 131072 / 1353245); }
    toneEnabled() { return (this.regs[0x70] & 0x8000) !== 0; }
    soundChanged() {
      // On the air: tone 1 while the PA is keyed, the tone path is on (tx_tone) and TX is not muted.
      const t = this.tx, muted = (this.regs[0x50] & 0x8000) !== 0;
      const txHz = t.carrier && t.toneOn && !muted && this.toneEnabled() ? this.toneHz() : 0;
      const speaker = this.audioPath && this.toneEnabled() && !t.carrier;
      const state = { T: this.T, speakerHz: speaker ? this.toneHz() : 0, txOn: t.carrier, txHz,
                      txFreq: this.airFreq(), power: t.power, audioPath: this.audioPath,
                      fm: this.fm.on && !this.fm.mute ? this.fm.freq : 0 };
      const tv = this.beamVfo || this.env.vfo;
      state.toneType = this.beamVfo ? 0 : (tv.txCodeType || 0); state.toneCode = tv.txCode || 0; state.mod = tv.modulation || 0;
      const key = JSON.stringify([state.speakerHz, state.txOn, state.txHz, state.txFreq, state.audioPath, state.fm, state.toneType, state.toneCode]);
      if (key === this.soundKey) return;
      this.soundKey = key;
      if (this.env.audio) this.env.audio.state(state);
      if (this.env.air.tx) this.env.air.tx(state);
    }

    // ---- services ----
    onStub(name) {
      const R = this.cpu.r, m = this.mem, env = this.env, a = this.app;
      this.callCounts[name] = (this.callCounts[name] || 0) + 1;
      switch (name) {
        case 'get_key': {
          this.tick(0.4);
          this.journalTick();
          const key = this.key;
          if (a && a.wake) { if (key === KEY_INVALID) a.wake = false; this.ret(KEY_INVALID); break; }
          if (!this.saver) {
            if (key !== KEY_INVALID) this.blOn();
            this.ret(key);
            break;
          }
          if (key === KEY_INVALID) { this.ret(KEY_SAVER); break; }
          this.saverExit();
          if (key === KEYS.PTT) { this.ret(KEYS.PTT); break; }
          if (a) a.wake = true;
          this.ret(KEY_WAKE);
          break;
        }
        case 'delay_ms': this.tick(R[0]); break;
        case 'ticks_ms': this.tick(0.01); this.ret(this.ticksMs()); break;
        case 'cycles_48mhz':
          this.tick(env.cycleMs || 0.03);
          this.ret((a && !env.compat ? a.cycBase : 0) + Math.floor(this.T * 48000));
          break;
        case 'blit_full': for (let p = 1; p < 8; p++) this.page(p); this.tick(7 * BLIT_PAGE_MS); break;
        case 'blit_status': this.page(0); this.tick(BLIT_PAGE_MS); break;
        case 'blit_line': this.page(R[0] + 1); this.tick(BLIT_PAGE_MS); break;
        case 'blit_page': {
          const p = R[0];
          if (p === 8) for (let q = 1; q < 8; q++) this.page(q); else if (p < 8) this.page(p);
          this.tick(BLIT_PAGE_MS * (p === 8 ? 7 : 1));
          break;
        }
        case 'lcd_feed': {
          const n = R[0];
          if (n === 0) this.feed = 0;
          else {
            const done = Math.floor((this.feed || 0) / LCD_PAGE);
            this.feed = Math.min((this.feed || 0) + n, 8 * LCD_PAGE);
            for (let p = done; p < Math.floor(this.feed / LCD_PAGE); p++) this.page(p);
            this.tick(n * 0.0107);
          }
          this.ret(this.feed < 8 * LCD_PAGE ? 1 : 0);
          break;
        }
        case 'viewer_update': break;
        case 'play_tone': case 'play_tone_raw': {
          // play_tone: PrepareToPlayTone, AudioPathOn, PlayToneRaw, AudioPathOff.
          // play_tone_raw: the tone only, through whatever audio path is set.
          const hz = R[0] & 0xFFFF, ms = R[1] & 0xFFFF;
          if (name === 'play_tone') { this.audioPath = true; this.ampOnT = this.T; }
          // The speaker amplifier needs about 60 ms after the audio path is switched on: a tone
          // played sooner is heard only from then on (play_tone switches the path on and plays at
          // once, so a tone of 60 ms or less is not heard at all - KChat 1.5-1.8 on the radios)
          const mute = Math.min(ms, Math.max(0, (this.ampOnT === undefined ? -1e9 : this.ampOnT) + 60 - this.T));
          if (mute >= ms) this.log('audio', `tone ${hz} Hz not heard: the amplifier settles 60 ms after the audio path is on`);
          if (mute) this.tick(mute);
          this.regs[0x71] = scaleFreq(hz);
          this.regs[0x70] |= 0x8000;
          if (mute < ms) this.soundChanged();
          this.tick(ms - mute);
          this.regs[0x70] &= ~0x8000;
          if (name === 'play_tone') this.audioPath = false;
          this.soundChanged();
          break;
        }
        case 'prepare_tone': break;
        case 'tones_off_rx': this.regs[0x70] &= ~0x8000; this.soundChanged(); break;
        case 'led': this.led = !!(R[0] & 0xFF); break;
        case 'rssi_dbm':                               // BK4819_GetRSSI_dBm: REG_67 / 2 - 160
          if (env.compat) { this.ret(Math.trunc(this.rssi())); break; }
          this.ret((this.rssiRaw() >> 1) - 160);
          break;
        case 'bk_write': this.tick(0.03); this.bkWrite(R[0] & 0xFF, R[1] & 0xFFFF); break;
        case 'bk_read': this.tick(0.03); this.ret(this.bkRead(R[0] & 0x7F)); break;
        case 'set_agc': case 'set_af': case 'audio_scope': break;
        case 'audio_path': this.audioPath = !!(R[0] & 0xFF); if (this.audioPath) this.ampOnT = this.T; this.soundChanged(); break;
        case 'rx_freq': this.ret(env.vfo.rx); break;
        case 'tx_freq': this.ret(this.txFreq()); break;
        case 'cfg_load': {
          // app_cfg_load: at most 16 bytes of the app's own config; a proxy reads the target block
          const buf = R[0], n = R[1] & 0xFF;
          const k = a && a.proxy ? n : Math.min(n, LOCAL_MAX);
          m.write(buf, a ? env.flash.cfgLoad(a.h, a.proxy, n).subarray(0, k) : new Uint8Array(k).fill(0xFF));
          break;
        }
        case 'cfg_save': {
          if (!a) break;
          let n = R[1] & 0xFF;
          const buf = m.read(R[0], n);
          if (a.proxy) {
            if (!a.proxy.ok || n !== a.proxy.len || n < 4) break;
            const magic = new DataView(buf.buffer).getUint32(0, true);
            if (magic !== a.proxy.magic) break;
          } else if (n > LOCAL_MAX) n = LOCAL_MAX;
          const d = buf.slice(0, n);
          if (a.cfg && a.cfg.length === d.length && a.cfg.every((x, i) => x === d[i])) break;
          a.cfg = d;
          a.journalPending = true;
          this.journalTick();
          break;
        }
        case 'battery_sample': break;
        case 'backlight_on': this.saverExit(); this.blOn(); break;
        case 'backlight_update': this.blTick(); break;
        case 'tx_state': {
          // app_tx_state: TX disabled (locked out of band, or not allowed here), battery, modulation
          // in the firmware's order. TX lock: the VFO refuses outside the TX bands; with the
          // default F lock F4HWN transmits from 137 to 600 MHz (TX_freq_check, approximately)
          const f = this.txFreq(), v = this.rxVfo();
          const locked = v.txLock && (f < 13700000 || f > 60000000);
          if (!env.txAllowed || !(env.txAllowed(f)) || locked) this.ret(1);
          else if (this.batteryLevel === 0) this.ret(2);
          else if (this.batteryLevel > 6) this.ret(3);
          else if ((v.modulation || 0) !== 0) this.ret(1);
          else this.ret(0);
          break;
        }
        case 'tx_set_params':                            // RADIO_SetTxParameters: also the VFO's filter in REG_43
          this.regs[0x43] = this.bw43();
          this.tuneTo(this.txFreq()); this.tx.on = true; this.tx.carrier = true; this.regs[0x50] = 0x3B20; if (!env.compat) this.tick(10); this.soundChanged(); break;
        case 'tx_prepare': this.tuneTo(this.txFreq()); this.tx.on = true; if (!env.compat) this.tick(2); this.soundChanged(); break;
        case 'tx_tone': {                             // BK4819_TransmitTone: tone path on, mic off
          const hz = R[0] & 0xFFFF;
          this.tx.toneHz = hz; this.tx.toneOn = true;
          this.regs[0x50] = 0x3B20;                      // ExitTxMute after the settle
          this.regs[0x71] = scaleFreq(hz);
          this.regs[0x70] |= 0x8000;
          if (!env.compat) this.tick(50);                // the 50 ms settle
          this.soundChanged();
          break;
        }
        case 'tx_mute': this.regs[0x50] = R[0] & 0xFF ? 0xBB20 : 0x3B20; this.soundChanged(); break;
        case 'tx_carrier': this.tx.carrier = !!(R[0] & 0xFF); this.tx.on = this.tx.on || this.tx.carrier; this.soundChanged(); break;
        case 'tx_end':                                 // PA off, RADIO_SetupRegisters: back to the RX frequency
          this.tx = { on: false, carrier: false, toneHz: 0, toneOn: false, muted: true, power: this.tx.power };
          this.regs[0x70] &= ~0x8000;
          this.regs[0x43] = this.bw43();
          this.tuneTo(this.rxVfo().reverse ? this.rxVfo().rx + (this.rxVfo().txOffset || 0) : this.rxVfo().rx);
          this.soundChanged();
          break;
        case 'tx_power': {
          const lvl = R[0] & 0xFF;
          if (lvl <= 7) { this.tx.power = lvl; this.soundChanged(); }
          this.ret(env.vfo.power === undefined ? 7 : env.vfo.power);
          break;
        }
        case 'boot_callsign': {
          const buf = R[0], n = R[1] & 0xFF;
          if (n) {
            const s = (env.callsign || 'F4HWN').toUpperCase().replace(/[^A-Z0-9/]/g, '').slice(0, Math.min(12, n - 1));
            this.str(s, buf);
          }
          break;
        }
        case 'fm_enter': this.fm.on = true; this.fm.freq = R[0] & 0xFFFF; this.fm.band = R[1] & 3; this.soundChanged(); break;
        case 'fm_exit': this.fm.on = false; this.soundChanged(); break;
        case 'fm_set_freq': this.fm.freq = R[0] & 0xFFFF; this.fm.band = R[1] & 3; this.soundChanged(); break;
        case 'fm_mute': this.fm.mute = !!(R[0] & 0xFF); this.soundChanged(); break;
        case 'fm_lo': this.ret([875, 760, 760, 650][R[0] & 3]); break;
        case 'fm_hi': this.ret([1080, 1080, 900, 760][R[0] & 3]); break;
        case 'fm_valid': {
          const f = R[0] & 0xFFFF, st = (env.fmStations || []).some((s) => Math.abs(s.freq - f) < 1);
          this.ret(st && !env.compat ? 0 : 1);
          break;
        }
        case 'fm_state': {
          const p = R[0], s = this.fm.state;
          if (R[1] & 0xFF) {
            const d = m.read(p, 7);
            s[0] = d[0] | d[1] << 8; s[1] = d[2] | d[3] << 8; s[2] = d[4] & 3; s[3] = d[5] ? 1 : 0; s[4] = d[6];
          } else m.write(p, new Uint8Array([s[0] & 0xFF, s[0] >> 8, s[1] & 0xFF, s[1] >> 8, s[2], s[3], s[4]]));
          break;
        }
        case 'fm_commit': break;
        case 'nav_dir': {
          const k = R[0] & 0xFF, d = k === KEYS.UP ? 1 : k === KEYS.DOWN ? -1 : 0;
          this.ret(env.model === 'k5' ? d : -d);
          break;
        }
        case 'beam_prepare':                           // Beam's fixed channel: 434.500 MHz, narrow, low power
          this.beamVfo = { rx: 43450000, txOffset: 0, bandwidth: 1, power: 1, modulation: 0 };
          this.regs[0x38] = 43450000 & 0xFFFF; this.regs[0x39] = 43450000 >>> 16;
          break;
        case 'beam_draw': {                            // UI_DisplayStatus + UI_DisplayMain + one status line
          const S = this.services, text = this.readStr(R[0], 32), sp = this.cpu.r[13];
          const saved = Array.from(this.cpu.r);
          this.callFw(S.display_clear, []);
          this.callFw(S.status_clear, []);
          if (S.draw_battery) this.callFw(S.draw_battery, []);
          if (S.draw_frequency) this.callFw(S.draw_frequency, [env.vfo.rx, 20, 1]);
          if (text) this.callFw(S.print_bold, [this.str(text, SCRATCH), 2, 127, 5]);
          this.cpu.r.set(saved);
          this.cpu.r[13] = sp;
          break;
        }
        case 'beam_leave': case 'beam_rx': case 'beam_send': break;
        case 'beam_rx_poll': this.ret(0); break;
        case 'beam_get': if (R[0]) m.write(R[0], this.channelBytes(env.vfo)); break;
        case 'beam_save': {
          if (!a || a.pending || !R[0]) { this.ret(0xFFFF); break; }
          const used = new Set(env.channels.map((c) => c.index));
          let idx = 0;
          while (idx < 1024 && used.has(idx)) idx++;
          if (idx >= 1024) { this.ret(0xFFFF); break; }
          a.pending = { kind: 'beam', index: idx, ch: this.parseChannel(m.read(R[0], 44)) };
          this.ret(idx);
          break;
        }
        case 'vfo_stage': {
          if (!a || a.pending || !R[0]) { this.ret(0); break; }
          const ch = this.parseChannel(m.read(R[0], 44));
          if (ch.rx < 1800000 || ch.rx > 130000000) { this.ret(0); break; }
          a.pending = { kind: 'vfo', ch };
          this.ret(1);
          break;
        }
        case 'mr': {
          const op = R[0] & 0xFF, index = R[1] & 0xFFFF, out = R[2];
          if (op === 0) {
            const c = env.channels.find((x) => x.index === index);
            if (!c || index >= 1024) { this.ret(-1); break; }
            if (out) {
              const d = new Uint8Array(16), v = new DataView(d.buffer);
              v.setUint32(0, c.freq, true);
              for (let i = 0; i < Math.min(10, c.name.length); i++) d[4 + i] = c.name.charCodeAt(i) & 0x7F;
              m.write(out, d);
            }
            this.ret(c.list || 0);
          } else if (op === 1) {
            if (index < 1 || index > 24) { this.ret(-1); break; }
            const nm = (env.listNames[index - 1] || '').slice(0, 4).replace(/\s+$/, '');
            if (out) this.str(nm, out);
            this.ret(nm.length);
          } else if (op === 2) {
            if (!a || a.pending || !env.channels.some((x) => x.index === index)) { this.ret(-1); break; }
            a.pending = { kind: 'mr', index };
            this.ret(0);
          } else this.ret(-1);
          break;
        }
        case 'gps_position': {
          const g = env.gps ? env.gps() : null;
          if (g && R[0]) {
            const d = new Uint8Array(8), v = new DataView(d.buffer);
            v.setInt32(0, Math.round(g.lat * 360000), true);
            v.setInt32(4, Math.round(g.lon * 360000), true);
            m.write(R[0], d);
          }
          this.ret(g ? 1 : 0);
          break;
        }
        case 'rand32': {
          let x = this.xs;
          x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
          this.xs = x; this.ret(x);
          break;
        }
        case 'asset_read': {
          const off = R[0] & 0xFFFF, buf = R[1], n = R[2] & 0xFFFF;
          if (!a || off >= a.h.assetSize) { this.ret(0); break; }
          const k = Math.min(n, a.h.assetSize - off);
          m.write(buf, env.flash.read(env.flash.base(a.slot) + 0x100 + off, k));
          if (!env.compat && env.timing !== 'fixed') this.tick(0.05 + k * 0.002);  // an SPI flash read: ~2 us a byte (not
                                                         // on fixed timing: the time is the app's waits only)
          this.ret(k);
          break;
        }
        case 'sys_storage_read': m.write(R[1], env.flash.read(R[0], R[2])); break;
        case 'sys_stack_free_now': this.ret(Math.max(0, this.cpu.r[13] - (this.services.sys_ram_end || RAM + 0x3000))); break;
        case 'sys_stack_free_min': this.ret(Math.max(0, Math.min(this.minSp, this.cpu.r[13]) - (this.services.sys_ram_end || RAM + 0x3000))); break;
        case 'af_capture_open': if (a) a.afc = true; break;
        case 'af_capture_close': if (a) a.afc = false; break;
        case 'af_capture_sample': this.tick(0.005); this.ret(this.audioSample()); break;
        case 'handoff': {
          const name = this.readStr(R[0], 16), len = Math.min(R[2] & 0xFF, HANDOFF_MAX);
          this.handoffMail = null;                       // the last call wins
          this.handoffUnread = false;                    // and drops a message not read yet
          const t = env.flash.apps().find((x) => x.name === name.slice(0, 16) && this.valid(x));
          if (!t) { this.ret(0); break; }
          this.handoffMail = { slot: t.slot, name: t.name, msg: len ? m.read(R[1], len) : new Uint8Array(0), from: a ? a.h.name : '' };
          this.ret(1);
          break;
        }
        case 'handoff_read': {
          if (!this.handoffUnread || !this.lastMail) { this.ret(-1); break; }
          this.handoffUnread = false;
          const mail = this.lastMail, max = R[1] & 0xFF, n = Math.min(mail.msg.length, max);
          if (n) m.write(R[0], mail.msg.subarray(0, n));
          if (R[2]) this.str(mail.from.slice(0, 16), R[2]);
          this.ret(mail.msg.length);
          break;
        }
        case 'serial_ctl': this.ret(env.serial ? env.serial.ctl(R[0] & 0xFF) : 0); break;
        case 'serial_read': {
          if (!env.serial) { this.ret(0); break; }
          const d = env.serial.read(R[0] & 0xFF, R[2] & 0xFFFF);
          if (d.length) m.write(R[1], d);
          this.ret(d.length);
          break;
        }
        case 'serial_write': {
          const n = R[2] & 0xFFFF;
          this.tick(n * 0.01);
          this.ret(env.serial ? (env.serial.write(R[0] & 0xFF, m.read(R[1], n)) ? 1 : 0) : 0);
          break;
        }
        default:
          if (!this.unknown.has(name)) { this.unknown.add(name); this.log('note', `${name}() is not emulated: returns 0`); }
          this.ret(0);
      }
    }

    // app_beam_channel_t (app_api.h, 44 bytes): the VFO as apps read and stage it.
    channelBytes(vfo) {
      const d = new Uint8Array(44), v = new DataView(d.buffer);
      v.setUint32(0, vfo.rx >>> 0, true);
      v.setUint32(4, Math.abs(vfo.txOffset || 0), true);
      d[8] = vfo.rxCode || 0; d[9] = vfo.txCode || 0; d[10] = vfo.rxCodeType || 0; d[11] = vfo.txCodeType || 0;
      d[12] = vfo.modulation || 0;
      d[13] = vfo.txOffset > 0 ? 1 : vfo.txOffset < 0 ? 2 : 0;
      d[14] = vfo.txLock ? 1 : 0; d[15] = vfo.busyLock ? 1 : 0;
      d[16] = vfo.power === undefined ? 2 : vfo.power;
      d[17] = vfo.bandwidth || 0; d[18] = vfo.reverse ? 1 : 0; d[19] = vfo.pttId || 0; d[20] = vfo.dtmfDecode ? 1 : 0;
      d[21] = vfo.step === undefined ? 5 : vfo.step;
      d[22] = vfo.scramble || 0; d[23] = bandOf(vfo.rx); d[24] = vfo.scanlist || 0; d[25] = vfo.compander || 0;
      const name = vfo.name || '';
      for (let i = 0; i < Math.min(16, name.length); i++) d[26 + i] = name.charCodeAt(i) & 0x7F;
      return d;
    }
    parseChannel(d) {
      const v = new DataView(d.buffer, d.byteOffset, 44);
      let name = '';
      for (let i = 0; i < 16 && d[26 + i]; i++) name += String.fromCharCode(d[26 + i]);
      const off = v.getUint32(4, true);
      return { rx: v.getUint32(0, true), txOffset: d[13] === 1 ? off : d[13] === 2 ? -off : 0,
               rxCode: d[8], txCode: d[9], rxCodeType: d[10] & 3, txCodeType: d[11] & 3, modulation: d[12],
               txLock: !!d[14], busyLock: !!d[15], power: d[16], bandwidth: d[17], reverse: !!d[18], pttId: d[19],
               dtmfDecode: !!d[20], step: d[21], scramble: d[22], scanlist: d[24], compander: d[25], name: name.trim() };
    }

    // ---- backlight and the screen saver (APP_ModalBacklightTick) ----
    blOn() { this.backlight = true; this.blLast = this.T; }
    saverExit() { this.saver = false; this.blOn(); }
    blTick() {
      const t = this.env.blTimeoutS;
      if (!t || !this.backlight) return;
      if (this.T - this.blLast >= t * 1000) {
        this.backlight = false;
        // the firmware's screen saver (menu SetSav; OFF unless set): only then an app with the
        // screen-saver flag gets APP_KEY_SAVER and the radio shows its logo or matrix instead
        if (this.app && (this.app.h.flags & FLAG.SCREEN_SAVER) && this.env.saverMode && this.env.saverMode !== 'off') this.saver = true;
      }
    }
    // ---- the resume journal (app_journal_config) ----
    journalTick() {
      const a = this.app;
      if (!a || !a.journalPending || this.tx.carrier) return;
      if (this.T - a.journalT < JOURNAL_GAP_MS) return;
      a.journalPending = false;
      a.journalT = this.T;
      a.journal = a.cfg;
      if (this.resume) this.resume.cfg = a.cfg;
    }

    // ---- run ----
    run(tUntil, maxSteps) {
      if (this.mode === 'wait') {
        // APP_WaitKeyRelease: 10 polls of 10 ms with no key; EXIT held for 1 s ends the chain.
        const p = this.pendingLaunch;
        while (this.T < tUntil && p.stable < 10) {
          if (this.key === KEY_INVALID) p.stable++;
          else { p.stable = 0; if (this.key === KEYS.EXIT && ++p.exitHeld >= 100) break; }
          this.T += 10;
        }
        if (p.exitHeld >= 100) { this.pendingLaunch = null; this.log('handoff', 'Hand-off chain ended: EXIT held'); this.mode = 'menu'; this.handoffUnread = false; this.drawHost(); return 0; }
        if (p.stable < 10) return 0;
        this.pendingLaunch = null;
        this.launch(p.slot, p.chain);
      }
      if (this.mode !== 'app') {
        if (this.T < tUntil) this.T = tUntil;
        return 0;
      }
      const cpu = this.cpu, R = cpu.r, patched = this.patched, cyc = this.env.timing === 'cycles';
      const stubHi = this.stubEnd, k = this.env.instrMs || 0, vma = this.vma, realIdx = this.realIdx;
      const prof = this.profile;                       // Map pc -> samples while profiling, else null
      let wasInApp = this.wasInApp !== false;
      let n = 0, c0 = cpu.cycles;
      try {
        while (this.T < tUntil && n < maxSteps) {
          const pc = R[15];
          if (pc >= STUB && pc < stubHi) {
            const name = this.stubs.get(pc);
            if (name) { this.uses[this.stubIdx.get(pc)]++; this.onStub(name); }
            if (this.mode !== 'app') return n;
          } else if (pc === MAGIC) {
            this.finish('return');
            return n;
          } else if (patched.size && patched.has(pc)) {
            this.onPatched(patched.get(pc));
          }
          const inApp = ((pc - vma) >>> 0) < OVERLAY_SZ;
          if (!inApp && wasInApp) { const k = realIdx.get(pc); if (k !== undefined) this.uses[k]++; }
          wasInApp = inApp;
          cpu.step();
          n++;
          if (cyc) { const dt = (cpu.cycles - c0) / 48000; this.T += dt; this.busyMs += dt; c0 = cpu.cycles; }
          if (prof !== null && --this.profLeft <= 0) { this.profLeft = PROF_EVERY; prof.set(pc, (prof.get(pc) || 0) + 1); }
          else if (k) this.T += k;
          if (R[13] < this.minSp) {
            this.minSp = R[13];
            if (R[13] < this.ramEnd) throw new CpuFault('stack overflow into the firmware RAM', R[15]);
          }
        }
        this.wasInApp = wasInApp;
      } catch (e) {
        this.error = e instanceof CpuFault ? e.message : String(e && e.message || e);
        this.fault = this.faultInfo(e);
        this.finish('fault');
      }
      return n;
    }
    faultInfo(e) {
      const R = this.cpu.r, pc = (e && e.pc !== undefined ? e.pc : R[15]) >>> 0;
      const inApp = pc >= this.vma && pc < this.vma + OVERLAY_SZ;
      // A backtrace guess: LR, then the stack words that look like return addresses into code.
      const code = (a) => (a & 1) && (((a - this.vma) >>> 0) < OVERLAY_SZ || (a >= FLASH && a < FLASH + FLASH_SZ));
      const back = [];
      if (code(R[14] >>> 0)) back.push((R[14] >>> 0) & ~1);
      for (let sp = R[13] >>> 0, i = 0; i < 64 && sp + 4 <= this.estack; i++, sp += 4) {
        let w;
        try { w = this.mem.read(sp, 4); } catch (x) { break; }
        const a = (w[0] | w[1] << 8 | w[2] << 16 | w[3] << 24) >>> 0;
        if (code(a) && back.length < 12 && !back.includes(a & ~1)) back.push(a & ~1);
      }
      return { message: this.error, pc, inApp, appOffset: inApp ? pc - this.vma : null,
               regs: Array.from(R), lr: R[14] >>> 0, back, sp: R[13] >>> 0, appName: this.app ? this.app.h.name : null };
    }

    press(name) {
      const k = name in KEYS ? KEYS[name] : KEY_INVALID;
      this.key = k;
      if (this.mode !== 'app' && this.mode !== 'wait' && k !== KEY_INVALID) this.hostKey(k);
      if (this.mode !== 'app') this.blOn();
    }
    release() { this.key = KEY_INVALID; }
    exitApp() { if (this.app) this.finish('return'); }
    // Power-on resume (APP_ResumeOverlay): the app again, with the message it was launched with.
    resumeLaunch(r) {
      if (r.mail) { this.lastMail = r.mail; this.handoffUnread = true; return this.launch(r.slot, { hops: 0, mail: true }); }
      return this.launch(r.slot);
    }
  }

  let spare = null;
  function gauss() {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u, v, s;
    do { u = Math.random() * 2 - 1; v = Math.random() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const f = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * f;
    return u * f;
  }

  root.RadioEmu = { Radio, KEYS, FIELDS, parseApp, gauss };
})(typeof globalThis !== 'undefined' ? globalThis : this);
