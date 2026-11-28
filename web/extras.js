// Bench extras: a GIF encoder for screen recordings, a WAV writer for the
// received audio, the waterfall of the virtual air and a build-folder watcher.
(function (root) {
  'use strict';

  // ---- GIF89a, a small palette, LZW per frame ----
  class GifWriter {
    constructor(width, height, palette) {          // palette: [[r,g,b], ...], 2..256 colours
      this.w = width; this.h = height;
      let bits = 1;
      while ((1 << bits) < palette.length) bits++;
      this.bits = Math.max(1, bits);
      this.pal = palette;
      this.out = [];
      this.header();
    }
    byte(b) { this.out.push(b & 255); }
    word(w) { this.byte(w); this.byte(w >> 8); }
    str(s) { for (const c of s) this.byte(c.charCodeAt(0)); }
    header() {
      this.str('GIF89a');
      this.word(this.w); this.word(this.h);
      this.byte(0x80 | ((this.bits - 1) << 4) | (this.bits - 1));   // global colour table
      this.byte(0); this.byte(0);
      for (let i = 0; i < (1 << this.bits); i++) { const c = this.pal[i] || [0, 0, 0]; this.byte(c[0]); this.byte(c[1]); this.byte(c[2]); }
      this.str('!\xFF\x0BNETSCAPE2.0'); this.byte(3); this.byte(1); this.word(0); this.byte(0);   // loop for ever
    }
    // indices: Uint8Array(w*h) of palette indices; delay in 1/100 s
    frame(indices, delay) {
      this.byte(0x21); this.byte(0xF9); this.byte(4); this.byte(0); this.word(Math.max(2, Math.round(delay))); this.byte(0); this.byte(0);
      this.byte(0x2C); this.word(0); this.word(0); this.word(this.w); this.word(this.h); this.byte(0);
      const minCode = Math.max(2, this.bits);
      this.byte(minCode);
      this.lzw(indices, minCode);
    }
    lzw(data, minCode) {
      const clear = 1 << minCode, eoi = clear + 1;
      let size = minCode + 1, next = eoi + 1, dict = new Map();
      const sub = [];
      let cur = 0, curBits = 0;
      const emit = (code) => {
        cur |= code << curBits; curBits += size;
        while (curBits >= 8) { sub.push(cur & 255); cur >>>= 8; curBits -= 8; }
      };
      emit(clear);
      let prefix = data[0];
      for (let i = 1; i < data.length; i++) {
        const c = data[i], key = prefix * 4096 + c;
        const got = dict.get(key);
        if (got !== undefined) { prefix = got; continue; }
        emit(prefix);
        if (next < 4096) {
          dict.set(key, next++);
          if (next > (1 << size) && size < 12) size++;
        } else {
          emit(clear);
          dict = new Map(); size = minCode + 1; next = eoi + 1;
        }
        prefix = c;
      }
      emit(prefix);
      emit(eoi);
      if (curBits > 0) sub.push(cur & 255);
      for (let i = 0; i < sub.length; i += 255) {
        const n = Math.min(255, sub.length - i);
        this.byte(n);
        for (let k = 0; k < n; k++) this.out.push(sub[i + k]);
      }
      this.byte(0);
    }
    finish() { this.byte(0x3B); return new Blob([new Uint8Array(this.out)], { type: 'image/gif' }); }
  }

  // ---- WAV, 16-bit mono ----
  function wavBlob(samples, rate) {                // samples: Int16Array
    const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
    const s = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    s(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); s(8, 'WAVE');
    s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    s(36, 'data'); v.setUint32(40, samples.length * 2, true);
    new Int16Array(buf, 44).set(samples);
    return new Blob([buf], { type: 'audio/wav' });
  }

  // ---- waterfall of the virtual air around the tuned frequency ----
  class Waterfall {
    constructor(canvas) {
      this.c = canvas; this.ctx = canvas.getContext('2d');
      this.spanHz = 100000;
      this.pal = Waterfall.palette();
    }
    static palette() {
      const stops = [[0, [8, 18, 32]], [0.35, [20, 70, 130]], [0.6, [30, 170, 190]], [0.8, [250, 200, 60]], [1, [255, 70, 40]]];
      const p = [];
      for (let i = 0; i < 256; i++) {
        const x = i / 255;
        let k = 0;
        while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
        const [x0, c0] = stops[k], [x1, c1] = stops[k + 1], t = (x - x0) / (x1 - x0);
        p.push([0, 1, 2].map((j) => Math.round(c0[j] + (c1[j] - c0[j]) * t)));
      }
      return p;
    }
    // One new line at the top; level(f) gives dBm for a frequency in 10 Hz units.
    line(centre, level) {
      const { c, ctx } = this, w = c.width, h = c.height;
      ctx.drawImage(c, 0, 0, w, h - 1, 0, 1, w, h - 1);
      const img = ctx.createImageData(w, 1), d = img.data, span = this.spanHz / 10;
      for (let x = 0; x < w; x++) {
        const f = centre + (x - w / 2) * span / w;
        const db = level(f), t = Math.max(0, Math.min(255, Math.round((db + 125) * 255 / 65)));
        const col = this.pal[t];
        d[x * 4] = col[0]; d[x * 4 + 1] = col[1]; d[x * 4 + 2] = col[2]; d[x * 4 + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    }
    freqAt(centre, x) { return Math.round(centre + (x - this.c.width / 2) * (this.spanHz / 10) / this.c.width); }
  }

  // ---- a build folder (or one .app) watched for new builds ----
  class Watcher {
    constructor(onChange) { this.onChange = onChange; this.timer = null; this.dir = null; this.file = null; this.seen = {}; }
    static supported() { return typeof root.showDirectoryPicker === 'function' || typeof root.showOpenFilePicker === 'function'; }
    async pickFolder() { this.dir = await root.showDirectoryPicker({ id: 'uvk1-build' }); this.file = null; this.start(); return this.dir.name; }
    async pickFile() {
      const [h] = await root.showOpenFilePicker({ id: 'uvk1-app', types: [{ description: 'F4HWN app', accept: { 'application/octet-stream': ['.app'] } }] });
      this.file = h; this.dir = null; this.start(); return h.name;
    }
    async entries() {
      if (this.file) return [this.file];
      const out = [];
      for await (const [name, h] of this.dir.entries()) if (h.kind === 'file' && /\.(app|elf)$/i.test(name)) out.push(h);
      return out;
    }
    start() { this.stop(); this.seen = {}; this.poll(true); this.timer = setInterval(() => this.poll(false), 1000); }
    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
    async poll(first) {
      if (this.busy) return;
      this.busy = true;
      try {
        const files = [];
        for (const h of await this.entries()) { const f = await h.getFile(); files.push(f); }
        const app = files.filter((f) => /\.app$/i.test(f.name)).sort((a, b) => b.lastModified - a.lastModified)[0];
        if (!app) return;
        const base = app.name.replace(/\.app$/i, '').toLowerCase();
        const elf = files.filter((f) => /\.elf$/i.test(f.name)).sort((a, b) =>
          ((b.name.toLowerCase().startsWith(base) ? 1e15 : 0) + b.lastModified) - ((a.name.toLowerCase().startsWith(base) ? 1e15 : 0) + a.lastModified))[0];
        const key = app.name + app.lastModified + app.size + (elf ? elf.name + elf.lastModified : '');
        if (key === this.seen.key) return;
        // wait for the build to finish writing: the same size twice
        if (!first && this.seen.pending !== key) { this.seen.pending = key; return; }
        this.seen.key = key;
        this.onChange({ app, elf, first, where: this.dir ? this.dir.name : app.name });
      } catch (e) {
        this.onChange({ error: e });
      } finally { this.busy = false; }
    }
  }

  root.BenchExtras = { GifWriter, wavBlob, Waterfall, Watcher };
})(typeof globalThis !== 'undefined' ? globalThis : this);
