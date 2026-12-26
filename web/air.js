// The virtual air around the emulated radio: signals on frequencies, what the
// receiver measures (RSSI, squelch) and hears (af_capture_sample: ADC values
// around the 2048 bias), and other emulator tabs on the same air through a
// BroadcastChannel (their transmissions become signals here).
(function (root) {
  'use strict';
  const BIAS = 2048, HISS = 40, FLOOR = -122, SQUELCH = -114;
  const TAU = 2 * Math.PI;

  let spare = null;
  function gauss() {                       // a standard normal draw (Marsaglia's polar method, a pair at a time)
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u, v, s;
    do { u = Math.random() * 2 - 1; v = Math.random() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const f = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * f;
    return u * f;
  }
  // A wall clock in milliseconds that all the tabs share (the epoch, sub-millisecond).
  const wallNow = () => (root.performance ? (performance.timeOrigin || 0) + performance.now() : Date.now());

  const MORSE = { A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---',
    K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-',
    V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-',
    5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.', '/': '-..-.', '?': '..--..', '.': '.-.-.-', ',': '--..--', '=': '-...-' };
  const DTMF = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], A: [697, 1633], 4: [770, 1209], 5: [770, 1336],
    6: [770, 1477], B: [770, 1633], 7: [852, 1209], 8: [852, 1336], 9: [852, 1477], C: [852, 1633],
    '*': [941, 1209], 0: [941, 1336], '#': [941, 1477], D: [941, 1633] };

  // Keyed spans (ms from the start) of a CW message.
  function cwSpans(text, wpm) {
    const dit = 1200 / wpm, spans = [];
    let t = 0;
    for (const word of text.toUpperCase().split(/\s+/).filter(Boolean)) {
      for (const ch of word) {
        const code = MORSE[ch];
        if (!code) continue;
        for (const mark of code) {
          const len = mark === '.' ? dit : 3 * dit;
          spans.push([t, t + len]);
          t += len + dit;
        }
        t += 2 * dit;
      }
      t += 4 * dit;
    }
    return { spans, length: t };
  }

  async function inflate(b64) {
    const bin = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ds = new DecompressionStream('deflate-raw');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new Int16Array(buf);
  }

  class Signal {
    constructor(o) {
      Object.assign(this, { id: Math.random().toString(36).slice(2, 9), enabled: true, dbm: -80, bw: 1250,
                            loop: true, gapMs: 3000, t0: 0, amp: 600 }, o);
      if (this.kind === 'cw') Object.assign(this, cwSpans(this.text || 'CQ', this.wpm || 18));
      if (this.kind === 'dtmf') this.length = (this.digits || '').length * 200;
    }
    // Length of one transmission (ms), for looping.
    duration() {
      if (this.kind === 'preset' || this.kind === 'wav') return this.pcm ? this.pcm.length * 1000 / this.fs : 0;
      if (this.kind === 'cw' || this.kind === 'dtmf') return this.length;
      return Infinity;
    }
    // Position in the current transmission, or -1 between them.
    pos(T) {
      const d = this.duration(), t = T - this.t0;
      if (t < 0) return -1;
      if (d === Infinity) return t;
      if (!this.loop) return t < d ? t : -1;
      const p = t % (d + this.gapMs);
      return p < d ? p : -1;
    }
    // Carrier level now (dBm), or null when the station is not transmitting.
    level(T) {
      if (!this.enabled) return null;
      if (this.kind === 'remote') return this.remote.level(T);
      const p = this.pos(T);
      if (p < 0) return null;
      if (this.kind === 'cw' && !this.spans.some(([a, b]) => a <= p && p < b)) return null;
      return this.dbm;
    }
    // Audio now, ADC LSB around 0.
    audio(T) {
      const p = this.pos(T);
      switch (this.kind) {
        case 'preset': case 'wav': {
          if (p < 0 || !this.pcm) return 0;
          const i = Math.floor(p * this.fs / 1000);
          return i < this.pcm.length ? this.pcm[i] * (this.kind === 'wav' ? this.amp : 1) : 0;
        }
        case 'tone': return this.amp * Math.sin(TAU * this.hz * (T - this.t0) / 1000);
        case 'cw': return this.amp * Math.sin(TAU * (this.hz || 700) * (T - this.t0) / 1000);
        case 'dtmf': {
          if (p < 0) return 0;
          const k = Math.floor(p / 200), on = p - k * 200 < 120, f = DTMF[(this.digits || '')[k]];
          if (!on || !f) return 0;
          const t = (T - this.t0) / 1000;
          return this.amp * 0.5 * (Math.sin(TAU * f[0] * t) + Math.sin(TAU * f[1] * t));
        }
        case 'mic': return this.mic ? this.mic.sample(T) * this.amp : 0;
        case 'remote': return this.remote.audio(T) * this.amp;
        default: return 0;
      }
    }
  }

  // Another tab's transmissions, replayed on this tab's time line.
  class Remote {
    // Each event carries the tone phase reached at its time, so the audio is a
    // pure function of T: the decoder and the speaker may read it in any order.
    constructor() { this.events = []; }
    push(e) {
      const ev = this.events, p = ev[ev.length - 1];
      e.phase = p ? (p.phase + TAU * (p.txOn ? p.txHz : 0) * (e.T - p.T) / 1000) % TAU : 0;
      if (p && e.T < p.T) e.T = p.T;                 // never before the previous event
      ev.push(e);
      if (ev.length > 4000) ev.splice(0, 2000);
    }
    at(T) {
      const ev = this.events;
      let lo = 0, hi = ev.length - 1, r = null;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (ev[mid].T <= T) { r = ev[mid]; lo = mid + 1; } else hi = mid - 1; }
      return r;
    }
    level(T) { const e = this.at(T); return e && e.txOn ? e.dbm : null; }
    audio(T) {
      const e = this.at(T);
      if (!e || !e.txOn || !e.txHz) return 0;
      return Math.sin(e.phase + TAU * e.txHz * (T - e.T) / 1000);
    }
  }

  class Air {
    constructor() {
      this.signals = [];
      this.presets = {};
      this.squelchDbm = SQUELCH;
      this.tabId = Math.random().toString(36).slice(2, 10);
      this.peers = new Map();
      this.remotes = new Map();
      this.timeMap = null;            // { tOf(wallMs), wallOf(T) } from the page
      this.rxBw = 1250;               // the receiver's channel width (10 Hz units): 12.5 kHz wide, 6.25 narrow
      this.rxMod = 0;                 // the receiver's demodulator: 0 FM, 1 AM, 2 USB
      this.onFsk = null;              // (packet, localT) for FSK packets from other tabs
      this.channel = null;
      this.onChange = null;
    }
    async loadPresets(list) {
      for (const p of list) this.presets[p.key] = { ...p, pcm: await inflate(p.data) };
    }
    add(o) {
      const s = new Signal(o);
      if (s.kind === 'preset') {
        const p = this.presets[s.preset];
        if (p) { s.pcm = p.pcm; s.fs = p.fs; }
      }
      this.signals.push(s);
      this.changed();
      return s;
    }
    remove(id) { this.signals = this.signals.filter((s) => s.id !== id); this.changed(); }
    changed() { if (this.onChange) this.onChange(); }

    // The strongest station heard on frequency f (10 Hz units) at T.
    onChannel(f, T) {
      let best = null, bestLvl = -999;
      for (const s of this.signals) {
        if (Math.abs(f - s.freq) > Math.min(s.bw, this.rxBw) / 2) continue;
        const l = s.level(T);
        if (l !== null && l > bestLvl) { best = s; bestLvl = l; }
      }
      return best ? { s: best, lvl: bestLvl } : null;
    }
    rssi(f, T) {
      let level = FLOOR;
      for (const s of this.signals) {
        const l = s.level(T);
        if (l === null) continue;
        // the receiver's filter: -6 dB at the channel edge, then a 45 dB skirt per half channel
        const x = Math.abs(f - s.freq) / (Math.min(s.bw, this.rxBw) / 2);
        level = Math.max(level, l - (x <= 1 ? 6 * x * x : 6 + 45 * (x - 1)));
      }
      return level + gauss() * 1.5;
    }
    squelch(f, T) {
      const c = this.onChannel(f, T);
      return !!c && c.lvl >= this.squelchDbm;
    }
    sample(f, T) {
      const c = this.onChannel(f, T);
      let v = BIAS + Math.round((Math.random() * 2 - 1) * HISS);
      // a station on another modulation is not demodulated: the receiver hears noise
      if (c && c.lvl >= this.squelchDbm - 6 && (c.s.mod || 0) === this.rxMod) {
        const snr = Math.max(0, Math.min(1, (c.lvl - FLOOR) / 30));
        if (this.rxMod === 0) {
          // FM: weak stations come with hiss and clicks, strong ones quieten the noise (capture)
          const click = snr < 0.4 && Math.random() < (0.4 - snr) * 0.004 ? (Math.random() * 2 - 1) * 900 : 0;
          v = BIAS + Math.round(c.s.audio(T) + (Math.random() * 2 - 1) * HISS * (1 - snr) * 1.5 + click);
        } else {
          // AM / USB: the noise stays under the signal, quieter as it gets stronger
          v = BIAS + Math.round(c.s.audio(T) * (0.4 + 0.6 * snr) + (Math.random() * 2 - 1) * HISS * (1.2 - snr));
        }
      }
      return v;
    }

    // ---- other tabs: one radio's transmissions are signals for the others ----
    connect() {
      if (typeof BroadcastChannel === 'undefined') return;
      this.channel = new BroadcastChannel('uvk1-bench-air');
      this.channel.onmessage = (e) => this.onMessage(e.data);
      this.hello();
      setInterval(() => this.hello(), 2000);
    }
    hello() {
      if (this.channel) this.channel.postMessage({ type: 'hello', id: this.tabId, at: Date.now(), radio: this.radioNo || 1, speed: this.speedOf ? this.speedOf() : 1 });
      const now = Date.now();
      for (const [id, t] of this.peers) if (now - t > 5000) { this.peers.delete(id); this.changed(); }
    }
    tx(state) {
      if (!this.channel || !this.timeMap) return;
      this.channel.postMessage({ type: 'tx', id: this.tabId, radio: this.radioNo || 1, wall: this.timeMap.wallOf(state.T), T: state.T, txOn: state.txOn,
                                 txHz: state.txHz, freq: state.txFreq, power: state.power,
                                 toneType: state.toneType || 0, toneCode: state.toneCode || 0, mod: state.mod || 0 });
    }
    fsk(pkt) {                         // an FSK packet this radio sends
      if (!this.channel || !this.timeMap) return;
      this.channel.postMessage({ type: 'fsk', id: this.tabId, wall: this.timeMap.wallOf(pkt.T), ...pkt });
    }
    onMessage(m) {
      if (!m || m.id === this.tabId) return;
      if (!this.peers.has(m.id)) { this.peers.set(m.id, Date.now()); this.changed(); }
      this.peers.set(m.id, Date.now());
      if (m.radio) { this.peerNo = this.peerNo || new Map(); this.peerNo.set(m.id, m.radio); }
      if (m.type === 'hello' && m.speed !== undefined) { this.peerSpeed = this.peerSpeed || new Map(); this.peerSpeed.set(m.id, m.speed); }
      if (!this.timeMap) return;
      if (m.type === 'fsk') {
        const sig = this.remotes.get(m.id), rm = sig && sig.remote;
        const want = this.timeMap.tOf(m.wall) + 150;
        const t = rm && rm.offset !== undefined && Math.abs(m.T + rm.offset - want) < 400 ? m.T + rm.offset : want;
        if (this.onFsk) this.onFsk(m, t);
        return;
      }
      if (m.type !== 'tx') return;
      let sig = this.remotes.get(m.id);
      if (!sig) {
        const no = this.peerNo && this.peerNo.get(m.id);
        sig = this.add({ kind: 'remote', label: no ? `Radio ${no} (another tab)` : 'Radio in another tab', freq: m.freq, dbm: -60, bw: 1250, remote: new Remote(), peer: m.id });
        this.remotes.set(m.id, sig);
      }
      sig.freq = m.freq;
      sig.toneType = m.toneType || 0; sig.toneCode = m.toneCode || 0; sig.mod = m.mod || 0;
      const lvl = m.power === null || m.power === undefined ? -60 : -80 + 4 * m.power;
      // Keep the sender's own spacing of events (an AFSK bit is 0.83 ms): one offset
      // between its time line and ours, set again only when the two drift apart.
      const want = this.timeMap.tOf(m.wall) + 150, rm = sig.remote;
      if (rm.offset === undefined || Math.abs(m.T + rm.offset - want) > 400) rm.offset = want - m.T;
      rm.push({ T: m.T + rm.offset, txOn: m.txOn, txHz: m.txHz, dbm: lvl });
      this.changed();
    }
  }

  // Live microphone, read on the emulator's time line (about 100 ms behind).
  class Mic {
    constructor(ctx, stream, timeMap) {
      this.ctx = ctx; this.timeMap = timeMap;
      this.sr = ctx.sampleRate;
      this.ring = new Float32Array(this.sr * 4);
      this.written = 0;
      this.lastWall = 0;
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (e) => {
        const d = e.inputBuffer.getChannelData(0);
        for (let i = 0; i < d.length; i++) this.ring[(this.written + i) % this.ring.length] = d[i];
        this.written += d.length;
        this.lastWall = wallNow();
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
      this.nodes = [src, proc, mute];
      this.stream = stream;
    }
    sample(T) {
      if (!this.timeMap || !this.written) return 0;
      const wall = this.timeMap.wallOf(T) - 120;
      const idx = Math.floor(this.written - (this.lastWall - wall) * this.sr / 1000);
      if (idx < 0 || idx >= this.written || idx < this.written - this.ring.length) return 0;
      return this.ring[idx % this.ring.length] * 2;
    }
    stop() { this.stream.getTracks().forEach((t) => t.stop()); this.nodes.forEach((n) => n.disconnect()); }
  }

  root.VirtualAir = { Air, Signal, Remote, Mic, cwSpans, MORSE, DTMF, wallNow };
})(typeof globalThis !== 'undefined' ? globalThis : this);
