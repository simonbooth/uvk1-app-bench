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
      const paddr = v.getUint32(o + 12, true), filesz = v.getUint32(o + 16, true);
      // [run address, bytes, load address]: .data is stored after the code and copied to RAM at reset
      if (type === 1 && filesz && (vaddr >>> 28) !== 9) segments.push([vaddr, bytes.slice(off, off + filesz), paddr]);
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
    // (a firmware without overlay apps - no app_api - boots all the same: it just runs no apps)
    if (!segments.some(([a]) => (a >>> 24) === 0x08)) throw new Error('This ELF has nothing for the radio\'s flash (0x08000000).');
    const fwa = secs.find((s) => s.nameStr === '.fw_assets');
    const vec = secs.find((s) => s.nameStr === '.isr_vector');
    // the GNU build ID (its note's descriptor, after a 16-byte head): Fusion's asset zone must carry the same
    const note = secs.find((s) => s.nameStr === '.note.gnu.build-id');
    const buildId = note && note.size >= 32 ? Array.from(bytes.subarray(note.off + 16, note.off + 32), (b) => b.toString(16).padStart(2, '0')).join('') : '';
    return {
      buildId,
      segments: segments.map(([a, d, p]) => [a, toB64(d), p]),
      vtor: vec ? vec.addr : 0x08002800,
      fwa_addr: fwa ? fwa.addr : 0x90000000,
      fwa: fwa ? toB64(bytes.slice(fwa.off, fwa.off + fwa.size)) : '',
      sym,
      fields: null,                    // the host's own service list (emu.js) is used
      funcs: elfInfo(bytes).funcs,
    };
  }

  // A raw firmware image (.bin: what the radio's bootloader writes - Quansheng's own firmware once unpacked, or a
  // custom firmware's release file): the vector table first, .data stored after the code. Where it goes: from its
  // reset vector - the application slot after the bootloader (0x08002800), or the flash's start for a whole dump.
  // Quansheng's update file format (as their updater and k5prog/K5TOOL read it): the image XORed with a repeating
  // 128-byte key, a 16-byte version string inserted at 0x2000, and a CRC16-XMODEM of all that in the last two bytes.
  const PACK_KEY = Uint8Array.from(('4722c0525d574894b16060db6fe34c7cd84ad68b30ec25e04cd9007fbfe35405e93a976bb06e0cfbb11ae2c9c15647e9'
    + 'baf142b6675f0f96f7c93c841b26e14e3b6f66e6a06ab0bfc6a5703aba189e271a535b71b1941e18f2d6810222fd5a2891dbba5d64c6fe86839c'
    + '501c730311d6af30f42c77b27dbb3f29285722d6928b').match(/../g), (h) => parseInt(h, 16));
  function crc16(b) {
    let c = 0;
    for (const x of b) { c ^= x << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
    return c;
  }
  // -> { image, version } or null when the bytes are not a packed file (the CRC is the test)
  function unpack(bytes) {
    const n = bytes.length;
    if (n < 0x2012 || crc16(bytes.subarray(0, n - 2)) !== (bytes[n - 2] | bytes[n - 1] << 8)) return null;
    const d = new Uint8Array(n - 2);
    for (let i = 0; i < n - 2; i++) d[i] = bytes[i] ^ PACK_KEY[i % 128];
    const version = String.fromCharCode(...d.subarray(0x2000, 0x2010)).replace(/\0.*$/s, '').trim();
    const image = new Uint8Array(n - 18);
    image.set(d.subarray(0, 0x2000)); image.set(d.subarray(0x2010), 0x2000);
    return { image, version };
  }

  function parseBin(bytes) {
    const vectors = (b) => {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength), sp = v.getUint32(0, true), reset = v.getUint32(4, true);
      return { sp, reset, ok: sp > 0x20000000 && sp <= 0x20004000 && (reset & 1) && (reset >>> 20) === 0x080 };
    };
    let version = '';
    if (bytes.length >= 8 && !vectors(bytes).ok) {
      const u = unpack(bytes);
      if (!u) throw new Error('This .bin neither starts with a vector table nor is a Quansheng update file (its checksum does not match).');
      if (!vectors(u.image).ok) throw new Error('This update file unpacks, but not to an image for this radio (no vector table).');
      bytes = u.image; version = u.version;
    }
    if (bytes.length < 0x100 || bytes.length > 0x20000) throw new Error('This file is not a firmware image for the radio (16 KiB to 128 KiB).');
    const { reset } = vectors(bytes);
    const fits = (base) => reset - base >= 0xC0 && reset - base < bytes.length;
    const base = fits(0x08002800) ? 0x08002800 : fits(0x08000000) ? 0x08000000 : -1;
    if (base < 0) throw new Error('This image\'s reset vector points outside it: it is not linked for the radio\'s flash.');
    if (base + bytes.length > 0x08020000) throw new Error('This image does not fit in the radio\'s 128 KiB of flash.');
    return { segments: [[base, toB64(bytes), base]], vtor: base, version, buildId: '', fwa_addr: 0x90000000, fwa: '', sym: {}, fields: null, funcs: [] };
  }

  root.FirmwareElf = { parseElf, parseBin, elfInfo, symbolize };
})(typeof globalThis !== 'undefined' ? globalThis : this);
