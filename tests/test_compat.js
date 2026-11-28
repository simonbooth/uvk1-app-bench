// Validation: every app scenario of App/apps/app_screenshot.py, same inputs, same screens.
const path = require('path'), WEB = path.join(__dirname, '..', 'web');
for (const f of ['cpu.js', 'flash.js', 'emu.js']) require(path.join(WEB, f));
const fs = require('fs');
const { Radio, KEYS } = globalThis.RadioEmu;
const { Flash, parseApp } = globalThis.ExtFlash;
const FW = (require(path.join(WEB, 'firmware.js')), globalThis.FW);
const REFS = process.env.REFS || path.join(__dirname, 'refs');   // made by tools/make_refs.py
const ref = JSON.parse(fs.readFileSync(path.join(REFS, 'apps_ref.json')));
const only = process.argv[2];
class FakeRng {
  constructor() { this.st = 12345; }
  u() { this.st = (Math.imul(this.st, 1103515245) + 12345) & 0x7fffffff; return this.st / 2147483648; }
  gauss(mu, sg) { return mu + sg * (this.u() * 2 - 1) * 1.7; }
  randint(a, b) { return a + Math.floor(this.u() * (b - a + 1)); }
}
function rssiFn(spec) {
  if (!spec) return null;
  switch (spec.t) {
    case 'steady': return (t, rng) => spec.dbm + rng.gauss(0, spec.sg);
    case 'burst': return (t, rng) => (spec.start_ms <= t && t < spec.start_ms + spec.length_ms ? spec.dbm : spec.floor) + rng.gauss(0, 1);
    case 'cw': return (t, rng) => (spec.spans.some(([a, b]) => a <= t && t < b) ? -78 : -121) + rng.gauss(0, 1.2);
    case 'fox': return (t, rng) => Math.min(-118 + t / 120, -70) + rng.gauss(0, 2.5);
    case 'band': return (t, rng, f) => {
      let level = -122.0;
      for (let [centre, peak, width] of [[14545000, -70, 900], [14550000, -84, 700], [14553750, -95, 600], [14561250, -101, 500]]) {
        peak += 3 * Math.sin(t / 700 + centre);
        level = Math.max(level, peak - 6 * ((f - centre) / width) ** 2);
      }
      return level + rng.gauss(0, 1.5);
    };
  }
}
let fails = 0;
for (const [name, r] of Object.entries(ref)) {
  if (only && name !== only) continue;
  const app = parseApp(new Uint8Array(fs.readFileSync(r.app)));   // the app as built in the firmware checkout
  const flash = new Flash();
  const slot = flash.install(app, 0);
  // a config proxy edits another app's block: install that app too, from the same checkout,
  // as the reference tool reads its assets (proxy_block in app_screenshot.py)
  const as = app.assets || new Uint8Array(0);
  if (as.length >= 28 && (as[0] | as[1] << 8 | as[2] << 16 | as[3] << 24) >>> 0 === 0x31505843) {
    const want = Buffer.from(as.subarray(4, 20)).toString('latin1').replace(/\0.*$/s, '');
    const dir = path.dirname(path.dirname(r.app));
    for (const d of fs.readdirSync(dir)) {
      const full = path.join(dir, d);
      if (!fs.statSync(full).isDirectory()) continue;
      for (const f of fs.readdirSync(full).filter((x) => x.endsWith('.app'))) {
        const t = parseApp(new Uint8Array(fs.readFileSync(path.join(full, f))));
        if (t.name === want) flash.install(t, 1);
      }
    }
  }
  if (r.cfg.length && r.cfg.length <= 16) {
    const o = flash.base(slot);
    flash.bytes.set(new Uint8Array(r.cfg).subarray(0, 16), o + 0x40);
  }
  const rng = new FakeRng(), rf = rssiFn(r.rssi);
  const air = {
    sample(f, T, t) {
      if (r.audio) { const i = Math.trunc((t - r.audio_at) * r.fs / 1000); if (i >= 0 && i < r.audio.length) return r.audio[i]; }
      return 2048 + rng.randint(-40, 40);
    },
    rssi(f, T, t) { return rf ? rf(t, rng, f) : -120; },
    squelch(f, T, t) { if (r.squelch !== 'audio') return false; const x = t - r.audio_at; return r.bursts.some(([a, b]) => a <= x && x < b); },
  };
  const env = { flash, air, compat: true, cycleMs: r.fs ? Math.min(0.03, 250 / r.fs) : 0.03, timing: 'fixed', vfo: { rx: r.freq, power: 0 }, model: 'k1',
    channels: r.channels.map(([freq, nm, list], index) => ({ index, freq, name: nm, list })), listNames: r.lists,
    txAllowed: () => true, serial: r.usb ? { ctl: (p) => p === 0 ? 3 : 0, read: () => new Uint8Array(0), write: () => true } : null };
  const radio = new Radio(FW, env);
  if (r.handoff) { radio.lastMail = { msg: new Uint8Array(r.handoff), from: r.hfrom }; radio.handoffUnread = true; radio.launch(slot, { hops: 0, mail: true }); }
  else radio.launch(slot);
  const res = []; const t0 = Date.now();
  for (const [label, t] of r.shots) {
    while (radio.T < t && radio.mode === 'app') {
      const k = r.keys.find(([kt, , d]) => radio.T >= kt && radio.T < kt + d);
      radio.key = k ? k[1] : 19;
      radio.run(Math.min(t, radio.T + 0.2), 2e6);
    }
    const rb = fs.readFileSync(path.join(REFS, `${name}_${label}.bin`));
    let diff = 0; for (let i = 0; i < 1024; i++) if (rb[i] !== radio.lcd[i]) diff++;
    if (diff) fails++;
    if (diff && process.argv[3] === 'show') {
      const pages = new Set(); for (let i = 0; i < 1024; i++) if (rb[i] !== radio.lcd[i]) pages.add(i >> 7);
      for (const p of pages) for (let bit = 0; bit < 8; bit++) {
        let a = '', b = '';
        for (let x = 0; x < 128; x++) { a += (rb[p*128+x] >> bit) & 1 ? '#' : '.'; b += (radio.lcd[p*128+x] >> bit) & 1 ? '#' : '.'; }
        if (a !== b || true) console.log('R ' + a + '\nJ ' + b);
      }
    }
    res.push(`${label}:${diff}`);
  }
  console.log(name.padEnd(12), radio.mode.padEnd(5), (radio.error || '').slice(0, 40), (Date.now() - t0 + 'ms').padStart(7), 'diff', res.join(' '), [...radio.unknown].join(','));
}
console.log('screens with differences:', fails);
if (only && process.argv[3] === 'show') {
  // dump last radio screen vs ref as ascii for differing rows
}
