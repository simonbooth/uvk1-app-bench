// The radio's speaker in the browser: the BK4819 tone generator (beeps,
// keyer sidetone, tones it transmits), the received audio of the tuned
// station when the app opens the audio path (or "hear received audio" is
// on), and broadcast FM. Events carry emulated time; they are played about
// 120 ms behind it, at 1x speed only.
(function (root) {
  'use strict';
  const LEAD = 0.12, RX_RATE = 16000;

  class Speaker {
    constructor() {
      this.ctx = null;
      this.enabled = false;
      this.volume = 0.5;
      this.hearRx = false;
      this.hearTx = true;
      this.anchor = null;             // { T, ctxT } maps emulated time to the audio clock
      this.speed = 1;
      this.state = null;
      this.rxNext = null;
    }
    start() {
      if (this.ctx) { this.ctx.resume(); return; }
      const AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) return;
      const ctx = this.ctx = new AC();
      // The radio's small speaker: nothing below ~300 Hz or above ~3.4 kHz, a presence
      // peak, and a little clipping when it is driven hard.
      this.master = ctx.createGain();
      this.master.gain.value = this.volume;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 300; hp.Q.value = 0.8;
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400; lp.Q.value = 0.9;
      const pk = ctx.createBiquadFilter(); pk.type = 'peaking'; pk.frequency.value = 1800; pk.Q.value = 1.2; pk.gain.value = 4;
      const sh = ctx.createWaveShaper();
      const curve = new Float32Array(1024);
      for (let i = 0; i < curve.length; i++) { const x = i / 511.5 - 1; curve[i] = Math.tanh(1.6 * x) / Math.tanh(1.6); }
      sh.curve = curve;
      this.master.connect(hp); hp.connect(lp); lp.connect(pk); pk.connect(sh); sh.connect(ctx.destination);
      this.osc = ctx.createOscillator();
      this.osc.type = 'sine';
      this.oscGain = ctx.createGain();
      this.oscGain.gain.value = 0;
      this.osc.connect(this.oscGain);
      this.oscGain.connect(this.master);
      this.osc.start();
    }
    setVolume(v) { this.volume = v; if (this.master) this.master.gain.value = v; }
    ctxTime(T) {
      if (!this.ctx) return 0;
      const now = this.ctx.currentTime;
      if (!this.anchor || Math.abs(this.anchor.ctxT + (T - this.anchor.T) / 1000 - (now + LEAD)) > 0.25)
        this.anchor = { T, ctxT: now + LEAD };
      return Math.max(now, this.anchor.ctxT + (T - this.anchor.T) / 1000);
    }
    playing() { return this.ctx && this.enabled && this.speed === 1; }
    // A change of what the radio makes audible (Radio.soundChanged).
    stateChange(s) {
      this.state = s;
      if (!this.playing()) { if (this.oscGain) this.oscGain.gain.value = 0; return; }
      const t = this.ctxTime(s.T);
      const hz = s.speakerHz || (s.txOn && this.hearTx ? s.txHz : 0);
      if (hz) {
        this.osc.frequency.setValueAtTime(hz, t);
        this.oscGain.gain.setTargetAtTime(0.25, t, 0.002);
      } else {
        this.oscGain.gain.setTargetAtTime(0, t, 0.002);
      }
    }
    // After each frame: the received audio (or broadcast FM) of [T0, T1).
    pump(radio, air, T0, T1) {
      if (!this.playing() || T1 <= T0) { this.rxNext = null; return; }
      const s = this.state || {};
      const fm = radio.fm && radio.fm.on && !radio.fm.mute;
      // (the firmware switches the speaker amp: audioPath; hearRx also plays what it keeps muted)
      const listening = !s.txOn && (fm || s.audioPath || this.hearRx);
      const rxOn = listening && (fm || (radio.squelchOpen ? radio.squelchOpen() : air.squelch(radio.tuned(), T0)));
      // the squelch tail: a short burst of noise as a carrier goes away, before the squelch shuts
      if (!rxOn && this.rxWas && listening && !fm) this.tail(T0);
      this.rxWas = rxOn;
      if (!rxOn) { this.rxNext = null; return; }
      const start = this.rxNext !== null && this.rxNext <= T1 && this.rxNext >= T0 - 50 ? this.rxNext : T0;
      const n = Math.floor((T1 - start) * RX_RATE / 1000);
      if (n <= 0) return;
      const buf = this.ctx.createBuffer(1, n, RX_RATE), d = buf.getChannelData(0);
      const f = radio.tuned();
      for (let i = 0; i < n; i++) {
        const T = start + i * 1000 / RX_RATE;
        d[i] = fm ? this.fmSample(radio.fm.freq, T, radio.env.fmStations || []) : (air.sample(f, T) - 2048) / 1600;
      }
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const g = this.ctx.createGain();
      g.gain.value = 0.6;
      src.connect(g); g.connect(this.master);
      src.start(this.ctxTime(start));
      this.rxNext = start + n * 1000 / RX_RATE;
    }
    tail(T) {
      const n = Math.floor(0.14 * RX_RATE), buf = this.ctx.createBuffer(1, n, RX_RATE), d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * 0.5 * Math.exp(-i / (n / 3));
      const src = this.ctx.createBufferSource();
      src.buffer = buf; src.connect(this.master); src.start(this.ctxTime(T));
    }
    // Broadcast FM: a station plays a soft chord progression; 100 kHz off it is noisy,
    // elsewhere there is only the hiss of an FM receiver between stations.
    fmSample(freq, T, stations) {
      let st = stations.find((x) => Math.abs(x.freq - freq) < 1), near = false;
      if (!st) { st = stations.find((x) => Math.abs(x.freq - freq) <= 1.01); near = !!st; }
      if (!st) return (Math.random() * 2 - 1) * 0.22;
      const t = T / 1000, bar = Math.floor(t / 2) % 4;
      const roots = [220, 174.6, 196, 164.8][(bar + st.freq) % 4];
      let v = 0;
      for (const r of [1, 1.26, 1.5]) v += Math.sin(2 * Math.PI * roots * r * t);
      const beat = 0.6 + 0.4 * Math.max(0, Math.sin(2 * Math.PI * 2 * t));
      return near ? v * 0.06 * beat + (Math.random() * 2 - 1) * 0.15 : v * 0.12 * beat + (Math.random() * 2 - 1) * 0.01;
    }
  }

  root.RadioSpeaker = { Speaker };
})(typeof globalThis !== 'undefined' ? globalThis : this);
