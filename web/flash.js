// The radio's external SPI flash (PY25Q16, 2 MiB) with the Apps region laid
// out as app_overlay.h describes it: 64 slots of 8 KiB from 0x102000, each a
// 4 KiB header sector (header, staged config, its owner, assets) and the code.
(function (root) {
  'use strict';

  const SIZE = 0x200000;
  const REGION = 0x102000, STRIDE = 0x2000, CODE = 0x1000, COUNT = 64;
  const CFG = 0x40, OWNER = 0x50, ASSETS = 0x100, ASSET_MAX = 0xF00;
  const MAGIC = 0x31504146, FLAG_COMMITTED = 1;
  const PROXY_MAGIC = 0x31505843, PROXY_MAX = 117, LOCAL_MAX = 16, SCREEN_SAVE_LEN = 1024;

  function crc32(data) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < data.length; i++) {
      let c = (crc ^ data[i]) & 0xFF;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function cstr(bytes, off, n) {
    let s = '';
    for (let i = 0; i < n && bytes[off + i] && bytes[off + i] !== 0xFF; i++) s += String.fromCharCode(bytes[off + i]);
    return s;
  }

  // Parse an .app file (pack_app.py): 64-byte header, code, assets.
  function parseApp(bytes) {
    if (bytes.length < 64) throw new Error('The file is too short to be an app.');
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (v.getUint32(0, true) !== MAGIC) throw new Error('Not an F4HWN app: the FAP1 header is missing.');
    const h = readHeader(bytes, 0);
    if (h.codeSize > 0x1000 || h.assetSize > ASSET_MAX || 64 + h.codeSize + h.assetSize > bytes.length)
      throw new Error('The app sizes in the header do not match the file.');
    h.code = bytes.slice(64, 64 + h.codeSize);
    h.assets = bytes.slice(64 + h.codeSize, 64 + h.codeSize + h.assetSize);
    h.header = bytes.slice(0, 64);
    if (crc32(h.code) !== h.codeCrc) throw new Error('The code CRC does not match: the file is damaged.');
    if (h.assetSize && (crc32(h.assets) & 0xFFFF) !== h.assetCrc)
      throw new Error('The asset CRC does not match: the file is damaged.');
    return h;
  }

  function readHeader(b, o) {
    const v = new DataView(b.buffer, b.byteOffset + o, 64);
    return {
      magic: v.getUint32(0, true), hdrVersion: v.getUint16(4, true), abiMajor: b[o + 6], apiMin: b[o + 7],
      codeSize: v.getUint32(8, true), codeCrc: v.getUint32(12, true), entry: v.getUint16(16, true),
      flags: v.getUint16(18, true), name: cstr(b, o + 20, 16), nameRaw: b.slice(o + 20, o + 36),
      version: cstr(b, o + 36, 16), vma: v.getUint32(52, true), caps: v.getUint32(56, true),
      assetSize: v.getUint16(60, true), assetCrc: v.getUint16(62, true),
    };
  }

  class Flash {
    constructor(bytes) {
      this.bytes = bytes && bytes.length === SIZE ? bytes : new Uint8Array(SIZE).fill(0xFF);
      this.security = new Uint8Array(3 * 0x400).fill(0xFF);   // the PY25Q16 security registers 1-3
      this.onChange = null;
    }
    changed() { if (this.onChange) this.onChange(); }
    read(addr, n) {
      const out = new Uint8Array(n).fill(0xFF);
      const a = addr >>> 0;
      if (a < SIZE) out.set(this.bytes.subarray(a, Math.min(SIZE, a + n)));
      return out;
    }
    base(slot) { return REGION + slot * STRIDE; }

    // A slot that the loader would accept (header magic, committed, sizes).
    header(slot) {
      const o = this.base(slot);
      const h = readHeader(this.bytes, o);
      if (h.magic !== MAGIC || !(h.flags & FLAG_COMMITTED) || h.codeSize > 0x1000 || h.assetSize > ASSET_MAX) return null;
      h.slot = slot;
      return h;
    }
    apps() {
      const out = [];
      for (let s = 0; s < COUNT; s++) { const h = this.header(s); if (h) out.push(h); }
      return out;
    }
    findByName(name) {
      for (let s = 0; s < COUNT; s++) {
        const h = this.header(s);
        if (h && h.name === name.slice(0, 16)) return h;
      }
      return null;
    }
    freeSlot() {
      for (let s = 0; s < COUNT; s++) if (!this.header(s)) return s;
      return -1;
    }
    // Install as UV Studio does: erase the header sector and the code sector,
    // keeping the config and its owner (an update keeps the settings).
    install(app, slot) {
      if (slot === undefined) {
        const same = this.findByName(app.name);
        slot = same ? same.slot : this.freeSlot();
      }
      if (slot < 0) throw new Error('All 64 app slots are in use: remove an app first.');
      const o = this.base(slot);
      const keep = this.bytes.slice(o + CFG, o + ASSETS);
      this.bytes.fill(0xFF, o, o + STRIDE);
      this.bytes.set(keep, o + CFG);
      this.bytes.set(app.header, o);
      this.bytes.set(app.assets, o + ASSETS);
      this.bytes.set(app.code, o + CODE);
      this.changed();
      return slot;
    }
    remove(slot) {
      const o = this.base(slot);
      this.bytes.fill(0xFF, o, o + STRIDE);
      this.changed();
    }
    code(h) { return this.bytes.slice(this.base(h.slot) + CODE, this.base(h.slot) + CODE + h.codeSize); }
    assets(h) { return this.bytes.slice(this.base(h.slot) + ASSETS, this.base(h.slot) + ASSETS + h.assetSize); }
    verify(h) {
      if (crc32(this.code(h)) !== h.codeCrc) return 'code';
      if (h.assetSize && (crc32(this.assets(h)) & 0xFFFF) !== h.assetCrc) return 'assets';
      return null;
    }
    exportApp(h) {
      const out = new Uint8Array(64 + h.codeSize + h.assetSize);
      out.set(this.bytes.subarray(this.base(h.slot), this.base(h.slot) + 64), 0);
      out.set(this.code(h), 64);
      out.set(this.assets(h), 64 + h.codeSize);
      return out;
    }

    // ---- config (app_cfg_load / app_cfg_save / app_cfg_commit) ----
    proxyOf(h, isValid) {
      if (h.assetSize < 28) return null;
      const a = this.base(h.slot) + ASSETS, v = new DataView(this.bytes.buffer, a, 28);
      if (v.getUint32(0, true) !== PROXY_MAGIC) return null;
      const p = { ok: false, name: this.bytes.slice(a + 4, a + 20), off: v.getUint16(20, true), len: this.bytes[a + 22],
                  reserved: this.bytes[a + 23], magic: v.getUint32(24, true), slot: 0xFF };
      if (p.reserved !== 0 || p.len === 0 || p.len > PROXY_MAX) return p;
      for (let s = 0; s < COUNT; s++) {
        const t = this.header(s);
        if (!t || s === h.slot || (isValid && !isValid(t)) || !eqBytes(t.nameRaw, p.name) || p.off > t.assetSize || p.len > t.assetSize - p.off) continue;
        const m = new DataView(this.bytes.buffer, this.base(s) + ASSETS + p.off, 4).getUint32(0, true);
        if (m !== p.magic) continue;
        p.slot = s; p.ok = true;
        return p;
      }
      return p;
    }
    cfgLoad(h, proxy, len) {
      if (proxy) {
        if (proxy.ok && len <= proxy.len) return this.read(this.base(proxy.slot) + ASSETS + proxy.off, len);
        return new Uint8Array(len).fill(0xFF);
      }
      const n = Math.min(len, LOCAL_MAX), o = this.base(h.slot), out = new Uint8Array(len).fill(0xFF);
      const owner = this.bytes.subarray(o + OWNER, o + OWNER + 16);
      if (owner[0] === 0xFF || eqBytes(owner, this.bytes.subarray(o + 20, o + 36))) out.set(this.bytes.subarray(o + CFG, o + CFG + n));
      return out;
    }
    cfgCommit(h, proxy, buf) {
      if (!buf || !buf.length) return;
      if (proxy) {
        if (!proxy.ok) return;
        const t = this.header(proxy.slot), a = this.base(proxy.slot) + ASSETS;
        this.bytes.set(buf.subarray(0, proxy.len), a + proxy.off);
        this.setAssetCrc(t);
      } else {
        const o = this.base(h.slot);
        this.bytes.set(buf.subarray(0, LOCAL_MAX), o + CFG);
        this.bytes.set(this.bytes.slice(o + 20, o + 36), o + OWNER);
      }
      this.changed();
    }
    setAssetCrc(h) {
      const crc = crc32(this.assets(h)) & 0xFFFF;
      new DataView(this.bytes.buffer, this.base(h.slot) + 62, 2).setUint16(0, crc, true);
    }
    // APP_FLAG_SAVE_SCREEN: the 1024 screen bytes over the end of the assets.
    saveScreen(h, screen) {
      if (h.assetSize < SCREEN_SAVE_LEN) return;
      this.bytes.set(screen, this.base(h.slot) + ASSETS + h.assetSize - SCREEN_SAVE_LEN);
      this.setAssetCrc(h);
      this.changed();
    }
  }

  function eqBytes(a, b) {
    for (let i = 0; i < 16; i++) {
      if (a[i] !== b[i]) return false;
      if (a[i] === 0) return true;
    }
    return true;
  }

  root.ExtFlash = { Flash, parseApp, crc32, SIZE, COUNT, LOCAL_MAX, PROXY_MAX, FLAG: { SCREEN_SAVER: 2, EXIT_TO_MAIN: 4, SAVE_SCREEN: 8 } };
})(typeof globalThis !== 'undefined' ? globalThis : this);
