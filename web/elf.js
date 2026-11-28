// Firmware image from an F4HWN ELF (build/<Preset>/f4hwn.<preset>.elf): the
// load segments, the firmware assets (.fw_assets, external flash) and the
// symbols the host needs. Same shape as firmware.js (tools/mkfw.py).
(function (root) {
  'use strict';

  const WANT = ['app_api', '__mb_workspace_start', '_estack', 'FW_ASSETS_Read', 'FW_ASSETS_ReadStr',
    'gBatteryDisplayLevel', 'gBatteryVoltageAverage', 'gSetting_battery_text'];

  function toB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return typeof btoa === 'function' ? btoa(s) : Buffer.from(bytes).toString('base64');
  }

  // Function symbols of any ELF: [[address (Thumb bit cleared), size, name], ...] sorted.
  function elfInfo(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (v.getUint32(0, false) !== 0x7F454C46 || bytes[4] !== 1 || bytes[5] !== 1) throw new Error('Not a 32-bit little-endian ELF.');
    const phoff = v.getUint32(28, true), shoff = v.getUint32(32, true);
    const phentsize = v.getUint16(42, true), phnum = v.getUint16(44, true);
    const shentsize = v.getUint16(46, true), shnum = v.getUint16(48, true);
    const cstr = (off) => { let t = ''; while (bytes[off]) t += String.fromCharCode(bytes[off++]); return t; };
    const secs = [];
    for (let i = 0; i < shnum; i++) {
      const o = shoff + i * shentsize;
      secs.push({ type: v.getUint32(o + 4, true), off: v.getUint32(o + 16, true), size: v.getUint32(o + 20, true), link: v.getUint32(o + 24, true) });
    }
    const funcs = [], all = {};
    const symtab = secs.find((x) => x.type === 2);
    if (symtab) {
      const strtab = secs[symtab.link];
      for (let o = symtab.off; o < symtab.off + symtab.size; o += 16) {
        const name = cstr(strtab.off + v.getUint32(o, true)), value = v.getUint32(o + 4, true), size = v.getUint32(o + 8, true);
        if (name) all[name] = value;
        if ((bytes[o + 12] & 15) === 2 && size && name) funcs.push([value & ~1, size, name]);
      }
    }
    funcs.sort((x, y) => x[0] - y[0]);
    const segs = [];
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      if (v.getUint32(o, true) === 1 && v.getUint32(o + 16, true)) segs.push([v.getUint32(o + 8, true), bytes.subarray(v.getUint32(o + 4, true), v.getUint32(o + 4, true) + v.getUint32(o + 16, true))]);
    }
    return { funcs, symbols: all, segments: segs };
  }

  // The function a code address is in, as "name+0x12" (funcs from elfInfo).
  function symbolize(funcs, addr) {
    if (!funcs || !funcs.length) return null;
    addr &= ~1;
    let lo = 0, hi = funcs.length - 1, best = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (funcs[m][0] <= addr) { best = m; lo = m + 1; } else hi = m - 1; }
    if (best < 0) return null;
    const [a, n, name] = funcs[best];
    if (addr >= a + n) return null;
    return { name, off: addr - a, text: addr === a ? name : `${name}+0x${(addr - a).toString(16)}` };
  }

  function parseElf(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (v.getUint32(0, false) !== 0x7F454C46) throw new Error('Not an ELF file.');
    if (bytes[4] !== 1 || bytes[5] !== 1) throw new Error('Not a 32-bit little-endian ELF: build the firmware for the radio.');
    if (v.getUint16(18, true) !== 40) throw new Error('This ELF is not for an ARM processor.');
    const phoff = v.getUint32(28, true), shoff = v.getUint32(32, true);
    const phentsize = v.getUint16(42, true), phnum = v.getUint16(44, true);
    const shentsize = v.getUint16(46, true), shnum = v.getUint16(48, true), shstrndx = v.getUint16(50, true);

    const segments = [];
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      const type = v.getUint32(o, true), off = v.getUint32(o + 4, true), vaddr = v.getUint32(o + 8, true);
      const filesz = v.getUint32(o + 16, true);
      if (type === 1 && filesz && (vaddr >>> 28) !== 9) segments.push([vaddr, bytes.slice(off, off + filesz)]);
    }

    const secs = [];
    for (let i = 0; i < shnum; i++) {
      const o = shoff + i * shentsize;
      secs.push({
        name: v.getUint32(o, true), type: v.getUint32(o + 4, true), addr: v.getUint32(o + 12, true),
        off: v.getUint32(o + 16, true), size: v.getUint32(o + 20, true), link: v.getUint32(o + 24, true),
        entsize: v.getUint32(o + 36, true),
      });
    }
    const cstr = (off) => { let s = ''; while (bytes[off]) s += String.fromCharCode(bytes[off++]); return s; };
    const shstr = secs[shstrndx];
    for (const s of secs) s.nameStr = cstr(shstr.off + s.name);

    const symtab = secs.find((s) => s.type === 2);
    if (!symtab) throw new Error('This ELF has no symbol table: use the ELF from the build, not a stripped copy.');
    const strtab = secs[symtab.link];
    const sym = {};
    for (let o = symtab.off; o < symtab.off + symtab.size; o += 16) {
      const name = cstr(strtab.off + v.getUint32(o, true));
      if (WANT.includes(name)) sym[name] = v.getUint32(o + 4, true);
    }
    for (const need of ['app_api', '__mb_workspace_start']) {
      if (sym[need] === undefined) throw new Error(`This firmware has no ${need}: it was built without overlay apps.`);
    }
    const fwa = secs.find((s) => s.nameStr === '.fw_assets');
    const ver = secs.find((s) => s.nameStr === '.rodata');
    void ver;
    return {
      segments: segments.map(([a, d]) => [a, toB64(d)]),
      fwa_addr: fwa ? fwa.addr : 0x90000000,
      fwa: fwa ? toB64(bytes.slice(fwa.off, fwa.off + fwa.size)) : '',
      sym,
      fields: null,                    // the host's own service list (emu.js) is used
      funcs: elfInfo(bytes).funcs,
    };
  }

  root.FirmwareElf = { parseElf, elfInfo, symbolize };
})(typeof globalThis !== 'undefined' ? globalThis : this);
