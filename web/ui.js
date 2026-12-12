// UV-K1 app bench: the page around the emulated radio.
(function () {
  'use strict';
  const { Radio } = globalThis.RadioEmu;
  const { Flash, parseApp, SIZE: FLASH_SIZE } = globalThis.ExtFlash;
  const { Air, Mic } = globalThis.VirtualAir;
  const { Speaker } = globalThis.RadioSpeaker;
  const { parseElf } = globalThis.FirmwareElf;
  const $ = (id) => document.getElementById(id);

  const MIN_PRESS_MS = 60;
    let SCALE = 2, GAP = 4;

  // ---- storage: IndexedDB for the flash and the firmware, localStorage for settings ----
  const db = {
    open() {
      return new Promise((res) => {
        try {
          const r = indexedDB.open('uvk1bench', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('kv');
          r.onsuccess = () => res(r.result);
          r.onerror = () => res(null);
        } catch (e) { res(null); }
      });
    },
    async get(k) {
      const d = await this.h;
      if (!d) return null;
      return new Promise((res) => {
        const q = d.transaction('kv').objectStore('kv').get(k);
        q.onsuccess = () => res(q.result || null);
        q.onerror = () => res(null);
      });
    },
    async set(k, v) {
      const d = await this.h;
      if (!d) return;
      d.transaction('kv', 'readwrite').objectStore('kv').put(v, k);
    },
    async del(k) { const d = await this.h; if (d) d.transaction('kv', 'readwrite').objectStore('kv').delete(k); },
  };
  db.h = db.open();
  // Each tab is a radio of its own: Radio 1, 2, ... with its own flash and settings.
  // A tab keeps its number when reloaded (sessionStorage); a new tab takes the lowest
  // number no open tab holds (each open radio refreshes a heartbeat every 2 s).
  const RADIO_NO = (() => {
    const forced = parseInt(new URLSearchParams(location.search).get('radio'), 10);
    if (forced >= 1 && forced <= 9) return forced;
    let n = 0;
    try { n = parseInt(sessionStorage.getItem('uvk1bench.radio'), 10) || 0; } catch (e) { /* ignore */ }
    const alive = (k) => { try { return Date.now() - (parseInt(localStorage.getItem('uvk1bench.alive.' + k), 10) || 0) < 5000; } catch (e) { return false; } };
    if (!n || alive(n)) { n = 1; while (n < 9 && alive(n)) n++; }
    try { sessionStorage.setItem('uvk1bench.radio', String(n)); } catch (e) { /* ignore */ }
    return n;
  })();
  const beat = () => { try { localStorage.setItem('uvk1bench.alive.' + RADIO_NO, String(Date.now())); } catch (e) { /* ignore */ } };
  beat(); setInterval(beat, 2000);
  window.addEventListener('pagehide', () => { try { localStorage.removeItem('uvk1bench.alive.' + RADIO_NO); } catch (e) { /* ignore */ } });
  const SUFFIX = RADIO_NO === 1 ? '' : '.r' + RADIO_NO;
  const SETTINGS = 'uvk1bench.settings' + SUFFIX, FLASH_KEY = 'flash' + (RADIO_NO === 1 ? '' : '-r' + RADIO_NO);
  function loadSettings() { try { return JSON.parse(localStorage.getItem(SETTINGS)) || {}; } catch (e) { return {}; } }
  function saveSettings() {
    const s = {
      model: env.model, skin: panelSkin, battery: env.battery, bl: env.blTimeoutS, sav: env.saverMode, fsknoise: env.fskNoise, call: env.callsign, resume: $('resume').checked,
      vfo: env.vfo, txok: $('txok').checked, channels: env.channels, lists: $('lists').value, fm: $('fmst').value,
      vol: speaker.volume, hearRx: speaker.hearRx, hearTx: speaker.hearTx,
      amb: $('amb').value, up: $('up').value, heat: $('heat').value, noise: $('noise').checked,
      gpsOn: $('gpsOn').checked, lat: $('lat').value, lon: $('lon').value, lcd: lcdOpt,
      signals: air.signals.filter((x) => !['wav', 'mic', 'remote'].includes(x.kind))
        .map((x) => ({ kind: x.kind, preset: x.preset, label: x.label, freq: x.freq, dbm: x.dbm, bw: x.bw, enabled: x.enabled,
                       hz: x.hz, text: x.text, wpm: x.wpm, digits: x.digits, gapMs: x.gapMs, toneType: x.toneType, toneCode: x.toneCode, mod: x.mod })),
    };
    try { localStorage.setItem(SETTINGS, JSON.stringify(s)); } catch (e) { /* private mode */ }
  }
  let saveTimer = null;
  function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveSettings, 400); }
  let flashTimer = null;
  function saveFlashSoon() { clearTimeout(flashTimer); flashTimer = setTimeout(() => db.set(FLASH_KEY, flash.bytes), 800); }

  // ---- state ----
  const S0 = loadSettings();
  let panelSkin = ['workbench', 'real', 'minimal'].includes(S0.skin) ? S0.skin : 'workbench';   // uv-kui's <uv-radio> skin
  const air = new Air();
  const speaker = new Speaker();
  let flash = new Flash();
  let fw = globalThis.FW, fwLabel = 'built-in';
  let radio = null, speed = 1, paused = false, last = 0, wallT = 0;
  let held = null, pressT = 0, releaseAt = -1;
  const logItems = [];
  const sensorState = { caseT: 23.4, lastT: null, heat: 0 };

  const serial = new globalThis.UsbSerial.UsbSerial();
  const env = {
    flash, air, serial, timing: 'cycles',
    model: S0.model || 'k1', battery: S0.battery || 7.9, blTimeoutS: S0.bl === undefined ? 30 : S0.bl, saverMode: S0.sav || 'off', fskNoise: S0.fsknoise || 0, callsign: S0.call || 'F4HWN',
    vfo: S0.vfo || { rx: 14480000, txOffset: 0, power: 2, name: '' },
    channels: S0.channels || [
      { index: 0, freq: 14550000, name: 'CALL 2M', list: 1 }, { index: 1, freq: 14565000, name: 'R2 RELAIS', list: 1 },
      { index: 2, freq: 14480000, name: 'APRS', list: 1 }, { index: 3, freq: 43350000, name: 'CALL 70CM', list: 2 },
      { index: 4, freq: 44600625, name: 'PMR 1', list: 3 }, { index: 5, freq: 44601875, name: 'PMR 2', list: 3 }],
    listNames: [], fmStations: [],
    uptime0: 0,
    txAllowed: (f) => $('txok').checked && f >= 1800000 && f <= 130000000,
    sensor, gps: () => $('gpsOn').checked ? { lat: parseFloat($('lat').value) || 0, lon: parseFloat($('lon').value) || 0 } : null,
    audio: { state: (s) => speaker.stateChange(s) },
    log: (k, t) => addLog(k, t),
    onChannels: () => { renderMem(); renderVfo(); saveSoon(); },
  };

  // ---- temperature sensor: room, case lag, self-heating ----
  function heat(model, s) {
    if (model === 'none') return 0;
    const a1 = model === 'k5' ? 1.8 : 3.6, a2 = model === 'k5' ? 5.4 : 5.2;
    return a1 * (1 - Math.exp(-s / 78)) + a2 * (1 - Math.exp(-s / 1680));
  }
  function sensor(uptimeMs) {
    const amb = parseFloat($('amb').value), s = uptimeMs / 1000;
    if (sensorState.lastT === null) sensorState.caseT = amb;
    else sensorState.caseT += (amb - sensorState.caseT) * (1 - Math.exp(-Math.max(0, s - sensorState.lastT) / 600));
    sensorState.lastT = s;
    sensorState.heat = heat($('heat').value, s);
    return { chip: sensorState.caseT + sensorState.heat, noise: $('noise').checked ? 1.5 : 0 };
  }

  // ---- LCD ----
  // The panel is uv-kui's <uv-radio> (lcd="external"): it holds the canvas, the bench draws on it. A model or
  // skin change builds a new canvas (a uv-lcd event).
  const panel = $('radio');
  let canvas = panel.lcdCanvas, ctx = canvas.getContext('2d');
  panel.addEventListener('uv-lcd', (e) => { canvas = e.detail.canvas; ctx = canvas.getContext('2d'); fitLcd(); });
  function fitLcd() {
    const dpr = window.devicePixelRatio || 1;
    const box = canvas.parentElement, cs = getComputedStyle(box);
    const room = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    if (room <= 0) return;
    canvas.style.margin = '0 auto';
    SCALE = Math.max(1, Math.floor(room * dpr / 132));
    GAP = 2 * SCALE;
    canvas.width = 128 * SCALE + 2 * GAP;
    canvas.height = 64 * SCALE + 2 * GAP;
    canvas.style.width = canvas.width / dpr + 'px';
    canvas.style.height = canvas.height / dpr + 'px';
    drawLcd(radio ? radio.lcd : new Uint8Array(1024));
    paintLcd();
    // the grid needs at least 3 device pixels per LCD pixel
    const g = $('lcdGrid');
    if (g) { g.disabled = SCALE < 3; g.closest('label').classList.toggle('off', SCALE < 3);
      g.closest('label').dataset.tip = SCALE < 3 ? 'Needs a larger or sharper screen: the pixels are too small for gaps here' : 'Show the gaps between the LCD pixels'; }
  }
  // ---- LCD look: UV Studio's colour sets (k5viewer.js COLOR_SETS: [pixels, glass]);
  // with the backlight off the same colours, darker and greyer; drawn at once ----
  // [name, pixels, glass, pixels unlit, glass unlit]: grey and orange are UV Studio's; the olive
  // screen lit is a brighter green, and unlit it is UV Studio's olive (#394d2d).
  const LCD_SETS = {
    g: ['Grey', '#2a213f', '#e5e0ec'], o: ['Orange', '#41310a', '#ffc125'],
    x: ['Olive', '#14240c', '#93bf5c', '#000000', '#394d2d'],
  };
  const lcdOpt = { color: 'g', invert: false, grid: false, smooth: false };
  let lcdRepaint = false, lastLcd = new Uint8Array(1024);
  // "Smooth screen changes" (off by default): UV Studio's LCD response, pixels rise
  // at 0.25 and fall at 0.05 per frame, colours blend at 0.15 per frame
  const pixLevel = new Float32Array(128 * 64);
  let shownFg = null, shownBg = null;
  const rgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  // the backlight off: 45 % darker, half the colour, as a lit LCD looks without light
  const unlit = (c) => { const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]; return c.map((v) => Math.round((l + (v - l) * 0.5) * 0.55)); };
  function lcdColors() {
    const set = LCD_SETS[lcdOpt.color] || LCD_SETS.g, off = radio && !radio.backlight;
    let fg, bg;
    if (off && set[3]) { fg = rgb(set[3]); bg = rgb(set[4]); }
    else { fg = rgb(set[1]); bg = rgb(set[2]); if (off) { fg = unlit(fg); bg = unlit(bg); } }
    if (lcdOpt.invert) [fg, bg] = [bg, fg];
    return [fg, bg];
  }
  function drawLcd(lcd) { if (lcd) lastLcd = lcd.slice(); lcdRepaint = true; }
  // one step of the smooth response; true while something still moves
  function smoothStep(target) {
    let moving = false;
    for (let c = 0; c < 3; c++) {
      const df = (target[0][c] - shownFg[c]) * 0.15, db = (target[1][c] - shownBg[c]) * 0.15;
      if (Math.abs(df) > 0.1) { shownFg[c] += df; moving = true; } else shownFg[c] = target[0][c];
      if (Math.abs(db) > 0.1) { shownBg[c] += db; moving = true; } else shownBg[c] = target[1][c];
    }
    for (let p = 0; p < 8; p++) for (let x = 0; x < 128; x++) {
      const byte = lastLcd[p * 128 + x];
      for (let bit = 0; bit < 8; bit++) {
        const i = (p * 8 + bit) * 128 + x, t = (byte >> bit) & 1, d = t - pixLevel[i];
        if (Math.abs(d) < 0.01) pixLevel[i] = t; else { pixLevel[i] += d * (d > 0 ? 0.25 : 0.05); moving = true; }
      }
    }
    return moving;
  }
  function paintLcd(crisp) {
    let [fg, bg] = lcdColors();
    let levels = null, moving = false;
    if (lcdOpt.smooth && !crisp) {
      if (!shownFg) { shownFg = fg.slice(); shownBg = bg.slice(); }
      moving = smoothStep([fg, bg]);
      fg = shownFg.map(Math.round); bg = shownBg.map(Math.round); levels = pixLevel;
    } else {
      shownFg = fg.slice(); shownBg = bg.slice();
      for (let p = 0; p < 8; p++) for (let x = 0; x < 128; x++) { const b = lastLcd[p * 128 + x]; for (let bit = 0; bit < 8; bit++) pixLevel[(p * 8 + bit) * 128 + x] = (b >> bit) & 1; }
    }
    const W = canvas.width, H = canvas.height, img = ctx.createImageData(W, H), d = img.data;
    for (let i = 0; i < d.length; i += 4) { d[i] = bg[0]; d[i + 1] = bg[1]; d[i + 2] = bg[2]; d[i + 3] = 255; }
    const gap = lcdOpt.grid && SCALE >= 3 ? 1 : 0, size = SCALE - gap;
    const faint = gap ? bg.map((v, k) => Math.round(v + (fg[k] - v) * 0.06)) : null;  // the cell of an unlit pixel
    for (let p = 0; p < 8; p++) for (let x = 0; x < 128; x++) {
      const byte = lastLcd[p * 128 + x];
      for (let bit = 0; bit < 8; bit++) {
        let c;
        if (levels) {
          let a = levels[(p * 8 + bit) * 128 + x];
          if (faint && a < 0.06) a = 0.06;
          if (a <= 0.004) continue;
          c = [0, 1, 2].map((k) => bg[k] + (fg[k] - bg[k]) * a);
        } else {
          const on = (byte >> bit) & 1;
          if (!on && !faint) continue;
          c = on ? fg : faint;
        }
        const x0 = GAP + x * SCALE, y0 = GAP + (p * 8 + bit) * SCALE;
        for (let yy = 0; yy < size; yy++) {
          let o = ((y0 + yy) * W + x0) * 4;
          for (let xx = 0; xx < size; xx++, o += 4) { d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return moving;
  }

  // ---- log ----
  function addLog(kind, text) {
    logItems.push({ kind, text, t: radio ? radio.T : 0 });
    if (logItems.length > 200) logItems.shift();
    renderLog();
    if (kind === 'launch' || kind === 'exit' || kind === 'handoff' || kind === 'error') renderApps();
    if (kind === 'launch' && !$('tab-system').hidden) renderServices();
  }
  function fmt(ms) {
    const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0');
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function renderLog() {
    $('log').innerHTML = logItems.slice().reverse().map((l) =>
      `<li class="${l.kind}"><b>${fmt(l.t)}</b>${esc(l.text)}</li>`).join('');
  }
  function setStatus(t, bad) { $('status').textContent = t; $('status').classList.toggle('bad', !!bad); }

  // ---- the radio ----
  function powerOn(resumeInfo) {
    sensorState.lastT = null;
    env.flash = flash;
    try {
      radio = new Radio(fw, env);
    } catch (e) {
      radio = null;
      setStatus('This firmware cannot run here: ' + e.message, true);
      return;
    }
    wallT = 0;
    if (resumeInfo && $('resume').checked) {
      addLog('power', 'Power on: resuming ' + (flash.header(resumeInfo.slot) || {}).name);
      radio.resumeLaunch(resumeInfo);
    } else addLog('power', 'Power on');
    canvas.classList.remove('dim');
    renderFw();
    renderApps();
    renderServices();
    renderInspector();
    busyRef = null;
    if ($('profBtn').classList.contains('accent')) radio.profile = new Map();   // keep profiling across a power cycle
  }

  // The wall clock radios share: every tab's performance.now() starts when that tab
  // opened, so between tabs it is offset by seconds; timeOrigin + now() is common.
  function timeMapNow() {
    const w = globalThis.VirtualAir.wallNow(), T = radio ? radio.T : 0;
    air.timeMap = { wallOf: (t) => w + (t - T) / speed, tOf: (wl) => T + (wl - w) * speed };
  }

  let lastFrameWall = 0, rafPending = false, lastBacklight = true, lastLed = '';
  function frame(now, fromTicker) {
    if (!fromTicker) rafPending = false;
    // Keep up with real time even when the browser hands this tab few frames (a
    // background tab, a busy machine): up to 3 s are caught up at once, so a radio in
    // another tab answers within the protocols' timeouts (an ACK within 2 s).
    const gap = last ? now - last : 16;
    const dt = Math.min(document.hidden ? 3000 : 1000, gap);
    last = now;
    lastFrameWall = performance.now();
    if (radio && !paused) {
      wallT += dt * speed;
      if (wallT < radio.T - 30000) wallT = radio.T - 30000;
      const ahead = (document.hidden ? 3000 : 1000) * speed;
      if (wallT > radio.T + ahead) wallT = radio.T + ahead;
      const T0 = radio.T;
      let budget = Math.min(1.5e8, Math.max(4e6, dt * speed * 48000));   // enough instructions for dt at 48 MHz
      while (radio.T < wallT && budget > 0) {
        let until = wallT;
        if (releaseAt >= 0) until = Math.min(until, releaseAt);
        const n = radio.run(until, Math.min(budget, 5e5));
        budget -= n;
        if (releaseAt >= 0 && radio.T >= releaseAt) { radio.release(); releaseAt = -1; }
        if (!n && radio.mode === 'app') break;
      }
      timeMapNow();
      speaker.speed = speed;
      speaker.pump(radio, air, T0, radio.T);
      wavTick(T0, radio.T);
    }
    if (radio) {
      if (radio.lcdDirty) { drawLcd(radio.lcd); radio.lcdDirty = false; }
      if (radio.backlight !== lastBacklight) { lastBacklight = radio.backlight; lcdRepaint = true; }
      const led = [radio.led && 'rx', radio.tx && radio.tx.carrier && 'tx'].filter(Boolean).join(' ');   // (each LED on its own)
      if (led !== lastLed) { lastLed = led; led ? panel.setAttribute('led', led) : panel.removeAttribute('led'); }
      tickUi();
    }
    if (lcdRepaint) lcdRepaint = paintLcd() === true;          // smooth changes keep repainting until settled
    gifTick();
    wfTick(now);
    if (!document.hidden && !rafPending) { rafPending = true; requestAnimationFrame((t) => frame(t)); }
  }
  // A hidden tab gets no animation frames and slowed timers, but a worker's
  // messages still arrive: they keep a radio in a background tab on the air.
  let ticker = null;
  try {
    const src = 'setInterval(() => postMessage(0), 16);';
    ticker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    // also when the page is visible but gets no frames (a window behind another one)
    ticker.onmessage = () => { const now = performance.now(); if (document.hidden || now - lastFrameWall > 60) frame(now, true); };
  } catch (e) { ticker = null; }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !rafPending) { rafPending = true; requestAnimationFrame((t) => frame(t)); } });

  let uiTick = 0, lagSmooth = 0;
  // radios in other tabs at another speed: their timing no longer matches this one's
  function otherSpeed() {
    if (!air.peerSpeed) return '';
    const odd = [...air.peers.keys()].filter((id) => (air.peerSpeed.get(id) || 1) !== speed).map((id) => 'Radio ' + ((air.peerNo && air.peerNo.get(id)) || '?') + (air.peerSpeed.get(id) === 0 ? ' is paused' : ' runs at ' + air.peerSpeed.get(id) + '×'));
    return odd.length ? odd.join(', ') + `, this one at ${speed}×: radios exchanging packets need the same speed.` : '';
  }
  function tickUi() {
    if (++uiTick % 10) return;
    if (uiTick % 60 === 0) { refreshUses(); profTick(); }
    const r = radio, a = r.app;
    const what = r.mode === 'app' && a ? `${a.h.name} running for ${fmt(r.T - a.t0)}` :
                 r.mode === 'menu' ? 'Apps menu' : r.mode === 'main' ? 'Main screen' : r.mode === 'error' ? 'App error' : 'Starting the next app';
    $('under').textContent = `${what}, radio on for ${fmt(r.T + r.uptime0)}` + (speed > 1 ? `, at ${speed}×` : '') + (paused ? ', paused' : '');
    $('pillText').textContent = paused ? 'Paused: ' + what : r.tx.carrier ? 'Transmitting: ' + what : what;
    $('pillDot').className = 'dot ' + (paused ? 'pause' : r.mode === 'error' ? 'err' : r.tx.carrier ? 'tx' : r.mode === 'app' ? 'run' : '');
    // behind real time: the browser gives this tab too little CPU or too few frames
    const behind = wallT - r.T;
    lagSmooth = lagSmooth * 0.7 + behind * 0.3;
    if (r.mode === 'app' && !paused && lagSmooth > 500 * speed) {
      setStatus(`This radio is running ${(lagSmooth / 1000).toFixed(1)} s behind real time` + (document.hidden ? ' (the browser slows background tabs)' : '') +
                '. Radio-to-radio exchanges with timeouts (acknowledgements) can fail: keep the radios in windows side by side.', true);
    } else if (r.mode === 'error') setStatus(r.message + (r.fault ? ': see Debug' : ''), true);
    else if (r.saver) setStatus(`Screen saver (${{ logo: 'LOGO', logoplus: 'LOGO+', matrix: 'MATRIX' }[env.saverMode] || 'on'}): the radio shows it here; the app pauses its drawing until a key.`);
    else if (otherSpeed()) setStatus(otherSpeed(), true);
    else if (!$('status').classList.contains('bad') || r.mode === 'app') setStatus(r.tx.carrier ? `Transmitting on ${(r.airFreq() / 100000).toFixed(5)} MHz` : '');
    $('chip').textContent = `The chip reads ${(sensorState.caseT + sensorState.heat).toFixed(1)} °C: case ${sensorState.caseT.toFixed(1)} °C plus ${sensorState.heat.toFixed(1)} °C self-heating.`;
    const f = r.tuned();
    document.querySelectorAll('.signals li[data-id]').forEach((li) => {
      const s = air.signals.find((x) => x.id === li.dataset.id);
      li.classList.toggle('live', !!s && s.level(r.T) !== null && Math.abs(f - s.freq) <= s.bw / 2);
    });
    const top = Object.entries(r.callCounts).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(', ');
    const rows = [
      ['State', what], ['Tuned', (f / 100000).toFixed(5) + ' MHz'], ['RSSI', r.mode === 'app' ? Math.round(air.rssi(f, r.T)) + ' dBm' : '–'],
      ['Stack free', r.app && r.minSp !== 0xFFFFFFFF ? (r.minSp - (r.services.sys_ram_end || 0x20003000)) + ' bytes at least (as on a radio, opened from the Apps menu; keep 240)' : '–'],
      ['Most called', top || '–'], ['Not emulated', [...r.unknown].join(', ') || 'none called'],
      ['Instructions', (r.cpu.steps / 1e6).toFixed(1) + ' million'],
    ];
    $('dbg').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    const fb = $('fault');
    if (r.fault) {
      const R = r.fault.regs, hex = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
      fb.hidden = false;
      const an = r.fault.appName;
      const back = (r.fault.back || []).map((a) => '  called from ' + where(a - 2, an)).join('\n');
      fb.textContent = `${r.fault.message}\n${an ? an + ': ' : ''}in ${where(r.fault.pc, an)}` + (r.fault.inApp ? `, offset 0x${r.fault.appOffset.toString(16)} of the app's code` : '') + '\n' +
        (back ? back + '\n' : '') + '\n' +
        R.slice(0, 13).map((v, i) => `r${i} ${hex(v)}`).join('  ') + `\nsp ${hex(R[13])}  lr ${hex(R[14])}  pc ${hex(r.fault.pc)}`;
    } else fb.hidden = true;
  }

  // ---- keys ----
  function press(name, el) {
    if (!radio) return;
    speaker.start && speaker.ctx && speaker.ctx.resume();
    if (held) release();
    held = { name, el };
    if (el) el.classList.add('down');
    radio.press(name);
    pressT = radio.T;
    releaseAt = -1;
    if (radio.mode !== 'app') { drawLcd(radio.lcd); renderApps(); }
  }
  function release() {
    if (!held) return;
    if (held.el) held.el.classList.remove('down');
    held = null;
    if (!radio) return;
    if (radio.T - pressT < MIN_PRESS_MS) releaseAt = pressT + MIN_PRESS_MS;
    else radio.release();
  }
  // the panel's keys: held as long as they are held (the panel shows them down itself)
  panel.addEventListener('uv-keydown', (e) => press(e.detail.key, null));
  panel.addEventListener('uv-keyup', () => release());
  const keyEl = (k) => panel.shadowRoot.querySelector(`[data-key="${k}"]`);   // (a PC key: shown down too)
  const KEYMAP = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'UP', ArrowRight: 'DOWN', Enter: 'MENU', Escape: 'EXIT',
    Backspace: 'EXIT', '*': 'STAR', s: 'STAR', S: 'STAR', '#': 'F', f: 'F', F: 'F', ' ': 'PTT', '[': 'SIDE1', ']': 'SIDE2' };
  for (let i = 0; i < 10; i++) KEYMAP[String(i)] = String(i);
  window.addEventListener('keydown', (e) => {
    if ($('helpDlg').open) return;                      // Esc closes the help, not EXIT
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); screenshot(); return; }
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    if ((e.key === 'p' || e.key === 'P') && !e.repeat) { togglePause(); return; }
    if ((e.key === 'r' || e.key === 'R') && !e.repeat && !e.ctrlKey && !e.metaKey) { toggleGif(); return; }
    if (e.key === '?') { openHelp(); return; }
    const ck = { g: 'g', o: 'o', x: 'x' }[e.key.toLowerCase()];
    if (ck && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) { setLcd('color', ck); return; }
    const k = KEYMAP[e.key];
    if (!k || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.activeElement && document.activeElement.tagName === 'BUTTON' && !document.activeElement.dataset.key && (e.key === 'Enter' || e.key === ' ')) return;
    e.preventDefault();
    press(k, keyEl(k));
  });
  window.addEventListener('keyup', (e) => { if (held && KEYMAP[e.key] === held.name) release(); });
  window.addEventListener('blur', release);

  // ---- apps in the flash ----
  function renderApps() {
    const apps = flash.apps(), run = radio && radio.app ? radio.app.slot : -1;
    $('apps').innerHTML = apps.length ? apps.map((h) => `<li class="${h.slot === run ? 'running' : ''}">
        <span class="n">${h.slot + 1}</span>
        <span class="nm">${esc(h.name)}<span class="v">${esc(h.version)}</span></span>
        <span class="acts">
          <button class="run" data-run="${h.slot}" data-tip="Start ${esc(h.name)} (code ${h.codeSize} B, assets ${h.assetSize} B)">${h.slot === run ? 'Restart' : 'Run'}</button>
          <button data-save="${h.slot}" data-tip="Download as ${esc(h.name)}.app, with its saved settings">Save</button>
          <button data-del="${h.slot}" aria-label="Remove" data-tip="Remove from the radio">✕</button>
        </span></li>`).join('')
      : '<li class="empty">No apps in the radio yet: add one below (Official or Community), install a .app file, or drop one on the page.</li>';
  }
  $('apps').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !radio) return;
    if (b.dataset.run !== undefined) {
      if (radio.app) radio.exitApp();
      radio.launch(Number(b.dataset.run));
      renderApps();
    } else if (b.dataset.save !== undefined) {
      const h = flash.header(Number(b.dataset.save));
      download(new Blob([flash.exportApp(h)]), h.name.replace(/[^\w-]+/g, '_') + '.app');
    } else if (b.dataset.del !== undefined) {
      const slot = Number(b.dataset.del);
      if (radio.app && radio.app.slot === slot) radio.exitApp();
      flash.remove(slot);
      if (radio.mode === 'menu') radio.drawHost();
      renderApps();
      if (cat.official || cat.community) renderCatalog();
    }
  });
  function install(bytes, from) {
    try {
      const app = parseApp(bytes), slot = flash.install(app);
      addLog('install', `${app.name} ${app.version} installed in slot ${slot + 1}` + (from ? ' from ' + from : ''));
      if (radio && radio.mode === 'menu') radio.drawHost();
      renderApps();
      if (cat.official || cat.community) renderCatalog();
      return slot;
    } catch (e) { setStatus(e.message, true); return -1; }
  }
  function b64bytes(s) { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
  // ---- Add an app: the catalogs UV Studio shows ----
  // Official: the firmware repository's archive/apps/v<firmware>/ (listed through GitHub's API, the files
  // from raw.githubusercontent.com), for the firmware the bench runs. Community: armel/fusion-community's
  // apps.json. Both are read from GitHub when online and kept in this browser; offline, the official list
  // falls back to the apps built into the page.
  const CAT_FW = 'v7.0.0';                               // the firmware image the bench runs
  const CAT_OFFICIAL_API = `https://api.github.com/repos/armel/uv-k1-k5v3-firmware-custom/contents/archive/apps/${CAT_FW}?ref=main`;
  const CAT_OFFICIAL_RAW = `https://raw.githubusercontent.com/armel/uv-k1-k5v3-firmware-custom/main/archive/apps/${CAT_FW}/`;
  const CAT_COMMUNITY = 'https://raw.githubusercontent.com/armel/fusion-community/main';
  const cat = { tab: 'official', official: null, community: null, state: {}, busy: {} };
  function verCmp(a, b) {                                // 1.10 > 1.9; non-numbers last
    const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number), pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
    return 0;
  }
  function catApiLevel() { return (radio && radio.apiLevel) || 4; }
  function catInstalled(name) {                          // the installed copy of an app, by its name
    const low = String(name).toLowerCase();
    return flash.apps().find((h) => h.name.toLowerCase() === low) || null;
  }
  async function sha256hex(bytes) {
    if (!(globalThis.crypto && crypto.subtle)) return null;
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('');
  }
  function builtInOfficial() {
    return (globalThis.BUNDLED_APPS || []).map((a) => {
      let h = null; try { h = parseApp(b64bytes(a.data)); } catch (e) { /* skip */ }
      return { name: a.name, version: a.ver, api: h ? h.apiMin : 3, size: Math.round(a.data.length * 3 / 4), builtIn: true, bytes: () => b64bytes(a.data) };
    });
  }
  async function readOfficial(force) {
    cat.state.official = 'loading'; renderCatalog();
    try {
      const r = await fetch(CAT_OFFICIAL_API, { cache: force ? 'no-cache' : 'default' });
      if (!r.ok) throw new Error('GitHub ' + r.status + (r.status === 403 ? ' (its hourly limit: try again later)' : ''));
      const files = (await r.json()).filter((f) => /\.app$/i.test(f.name));
      const out = [], queue = files.slice();
      const worker = async () => { for (let f; (f = queue.shift());) {
        try {
          const b = new Uint8Array(await (await fetch(CAT_OFFICIAL_RAW + encodeURIComponent(f.name))).arrayBuffer());
          const h = parseApp(b);
          out.push({ name: h.name, version: h.version, api: h.apiMin, size: b.length, file: f.name, data: b });
        } catch (e) { /* a file that is not an app: left out */ }
      } };
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      out.sort((a, b) => a.name.localeCompare(b.name));
      cat.official = { apps: out, read: new Date().toISOString(), from: 'github' };
      db.set('catalog-official', { apps: out.map((a) => ({ ...a, data: Array.from(a.data) })), read: cat.official.read });
      cat.state.official = 'ok';
    } catch (e) {
      const kept = await db.get('catalog-official');
      if (kept && kept.apps) { cat.official = { apps: kept.apps.map((a) => ({ ...a, data: new Uint8Array(a.data) })), read: kept.read, from: 'kept' }; }
      else cat.official = { apps: builtInOfficial(), read: null, from: 'builtin' };
      cat.state.official = 'offline'; cat.err = e.message;
    }
    renderCatalog();
  }
  async function readCommunity(force) {
    cat.state.community = 'loading'; renderCatalog();
    try {
      const r = await fetch(CAT_COMMUNITY + '/apps.json', { cache: force ? 'no-cache' : 'default' });
      if (!r.ok) throw new Error('GitHub ' + r.status);
      const j = await r.json();
      const apps = (j.apps || []).filter((a) => a && a.name && a.file).sort((a, b) => String(b.published || '').localeCompare(String(a.published || '')));
      cat.community = { apps, read: new Date().toISOString(), updated: j.updated, from: 'github' };
      db.set('catalog-community', { apps, read: cat.community.read, updated: j.updated });
      cat.state.community = 'ok';
    } catch (e) {
      const kept = await db.get('catalog-community');
      cat.community = kept ? { ...kept, from: 'kept' } : { apps: [], from: 'none' };
      cat.state.community = 'offline'; cat.err = e.message;
    }
    renderCatalog();
  }
  const catId = (s) => String(s).replace(/\.app$/i, '').replace(/[^a-z0-9]/gi, '').toLowerCase();   // as UV Studio
  function catInfo(a) {                                  // what a card shows, for either catalog
    if (cat.tab === 'community') return { desc: a.description, author: a.author, when: a.published ? new Date(a.published).toLocaleDateString() : '',
      fw: a.firmware, link: a.source, linkText: 'source', screen: a.screen, cat: a.category };
    const o = (globalThis.OFFICIAL_INFO || {})[catId(a.file || a.name)] || {};
    return { desc: o.desc, author: o.author, cat: o.cat, link: o.manual, linkText: 'manual', screen: o.screen, fw: a.builtIn ? 'built in' : CAT_FW };
  }
  function catScreen(b64, scale) {                       // an app's screen: 128 x 64, 8 rows of 128 column bytes
    try {
      const px = b64bytes(b64); if (px.length < 1024) return '';
      const c = document.createElement('canvas'); c.width = 128; c.height = 64;
      const g = c.getContext('2d'), im = g.createImageData(128, 64);
      for (let y = 0; y < 64; y++) for (let x = 0; x < 128; x++) {
        const on = (px[(y >> 3) * 128 + x] >> (y & 7)) & 1, o = (y * 128 + x) * 4;
        im.data[o] = on ? 40 : 226; im.data[o + 1] = on ? 36 : 222; im.data[o + 2] = on ? 56 : 236; im.data[o + 3] = 255;
      }
      g.putImageData(im, 0, 0);
      return `<img class="shot" alt="The app's screen" width="${128 * scale}" height="${64 * scale}" src="${c.toDataURL()}">`;
    } catch (e) { return ''; }
  }
  function renderCatalog() {
    const tab = cat.tab, data = cat[tab], st = cat.state[tab], q = ($('catSearch').value || '').trim().toLowerCase();
    $('catTabs').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.cat === tab)));
    let note = '';
    if (st === 'loading') note = 'Reading the catalog from GitHub...';
    else if (tab === 'official') {
      note = `The firmware's own apps for F4HWN ${CAT_FW}, the firmware this bench runs` + (data && data.from === 'github' ? ', read from GitHub now.'
        : data && data.from === 'kept' ? `; offline: the list read on ${new Date(data.read).toLocaleString()}.` : '; offline: the apps built into the page.');
    } else {
      note = 'Shared by their authors and listed in UV Studio\'s Community tab: not reviewed by F4HWN. An app runs native code with the radio\'s transmitter in reach: install only what you trust.'
        + (data && data.updated ? ` Catalog updated ${new Date(data.updated).toLocaleDateString()}.` : '') + (st === 'offline' ? (data && data.apps.length ? ' Offline: the list kept in this browser.' : ' Offline: not read yet.') : '');
    }
    if (st === 'offline' && cat.err) note += ` (${cat.err})`;
    $('catNote').textContent = note;
    const apps = ((data && data.apps) || []).filter((a) => !q || [a.name, a.author, a.description, a.category].some((x) => x && String(x).toLowerCase().includes(q)));
    const api = catApiLevel();
    $('catalog').innerHTML = apps.length ? apps.map((a, i) => {
      const have = catInstalled(a.name), newer = have && verCmp(a.version, have.version) > 0, tooNew = a.api > api;
      const key = tab + ':' + a.name, busy = cat.busy[key];
      const btn = tooNew ? `<span class="tag" data-tip="It needs app API ${a.api}; the bench's firmware has ${api}">needs newer firmware</span>`
        : busy ? '<span class="tag">...</span>'
        : have && !newer ? `<button data-cat-i="${i}" data-tip="Installed (${esc(have.version)}): install again">Installed</button>`
        : `<button class="run" data-cat-i="${i}" data-tip="${newer ? `Update ${esc(have.version)} -> ${esc(a.version)}` : `Install ${esc(a.name)} ${esc(a.version)}`}">${newer ? 'Update' : 'Install'}</button>`;
      const info = catInfo(a), meta = [info.cat && esc(info.cat), info.author && 'by ' + esc(info.author), info.when, info.fw && esc(info.fw)].filter(Boolean).join(' · ');
      const open = cat.open === key;
      return `<li class="${open ? 'open' : ''}">
        <span class="nm"><b>${esc(a.name)}</b><span class="v">${esc(a.version)}</span>
        <small>${meta}${info.desc ? ' - ' + esc(info.desc) : ''}${info.link ? ` · <a href="${esc(info.link)}" target="_blank" rel="noopener">${info.linkText}</a>` : ''}</small>
        ${open && info.screen ? `<span class="shot-inline">${catScreen(info.screen, 2)}</span>` : ''}</span>
        <span class="acts">${info.screen ? `<button class="iconbtn shotbtn" data-shot-i="${i}" aria-label="The app's screen" aria-expanded="${open}"><svg><use href="#i-picture"/></svg></button>` : ''}${btn}${tooNew ? '' : `<button class="iconbtn" data-dl-i="${i}" aria-label="Download ${esc(a.name)}.app" data-tip="Download ${esc(a.name)} ${esc(a.version)} as a .app file"><svg><use href="#i-download"/></svg></button>`}</span></li>`;
    }).join('') : `<li class="empty">${st === 'loading' ? 'Reading...' : q ? 'Nothing matches.' : 'No apps here.'}</li>`;
    cat.shown = apps;
  }
  async function catBytes(a) {                         // an app's file from its catalog (community: checked by SHA-256)
    let bytes = a.data ? (a.data instanceof Uint8Array ? a.data : new Uint8Array(a.data)) : a.bytes ? a.bytes() : null;
    if (bytes) return bytes;
    const r = await fetch(CAT_COMMUNITY + '/' + a.file.split('/').map(encodeURIComponent).join('/'), { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status === 404 ? 'it was removed from the catalog' : 'GitHub ' + r.status);
    bytes = new Uint8Array(await r.arrayBuffer());
    if (a.sha256) { const h = await sha256hex(bytes); if (h && h !== a.sha256) throw new Error('the file does not match the catalog (SHA-256)'); }
    return bytes;
  }
  async function catDownload(a) {
    try { download(new Blob([await catBytes(a)]), String(a.file ? a.file.split('/').pop() : a.name + '.app').replace(/[^\w.-]+/g, '_')); }
    catch (e) { setStatus(`${a.name}: ${e.message}`, true); }
  }
  async function catInstall(a) {
    const key = cat.tab + ':' + a.name; cat.busy[key] = true; renderCatalog();
    try {
      const bytes = await catBytes(a);
      const have = catInstalled(a.name);
      if (have) { if (radio && radio.app && radio.app.slot === have.slot) radio.exitApp(); flash.remove(have.slot); }
      install(bytes, cat.tab === 'community' ? 'the community catalog' : 'the official catalog');
    } catch (e) { setStatus(`${a.name}: ${e.message}`, true); }
    delete cat.busy[key]; renderCatalog();
  }
  $('catTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cat]'); if (!b) return;
    cat.tab = b.dataset.cat;
    if (!cat[cat.tab]) (cat.tab === 'official' ? readOfficial : readCommunity)(); else renderCatalog();
  });
  $('catSearch').addEventListener('input', renderCatalog);
  $('catRefresh').addEventListener('click', () => (cat.tab === 'official' ? readOfficial : readCommunity)(true));
  function catShow(btn, show) {
    const pv = $('catPreview'), a = show && cat.shown && cat.shown[Number(btn.dataset.shotI)], info = a && catInfo(a);
    if (!info || !info.screen) { pv.hidden = true; return; }
    pv.innerHTML = catScreen(info.screen, 3) + `<span>${esc(a.name)} ${esc(a.version)}</span>`;
    const r = btn.getBoundingClientRect(), w = 128 * 3 + 20;
    pv.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left - w - 12)) + 'px';
    pv.style.top = Math.max(8, Math.min(window.innerHeight - 64 * 3 - 52, r.top - 64 * 1.5)) + 'px';
    pv.hidden = false;
  }
  $('catalog').addEventListener('mouseover', (e) => { const b = e.target.closest('.shotbtn'); if (b) catShow(b, true); });
  $('catalog').addEventListener('mouseout', (e) => { const b = e.target.closest('.shotbtn'); if (b && !b.contains(e.relatedTarget)) catShow(b, false); });
  $('catalog').addEventListener('click', (e) => {
    const sb = e.target.closest('.shotbtn');
    if (sb) { const a = cat.shown[Number(sb.dataset.shotI)], key = cat.tab + ':' + a.name; cat.open = cat.open === key ? null : key; $('catPreview').hidden = true; renderCatalog(); return; }
    const dl = e.target.closest('button[data-dl-i]');
    if (dl) { const a = cat.shown && cat.shown[Number(dl.dataset.dlI)]; if (a) catDownload(a); return; }
    const b = e.target.closest('button[data-cat-i]'); if (!b) return;
    const a = cat.shown && cat.shown[Number(b.dataset.catI)]; if (a) catInstall(a);
  });
  $('file').addEventListener('change', async (e) => {
    for (const f of e.target.files) install(new Uint8Array(await f.arrayBuffer()), f.name);
    e.target.value = '';
  });
  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); document.body.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); document.body.classList.remove('drag'); }));
  document.addEventListener('drop', async (e) => {
    for (const f of (e.dataTransfer && e.dataTransfer.files) || []) {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (/\.elf$/i.test(f.name)) loadElf(bytes, f.name);
      else if (bytes.length === FLASH_SIZE) loadFlash(bytes, f.name);
      else install(bytes, f.name);
    }
  });
  function useFlash(f) {
    flash = f;
    flash.onChange = () => { saveFlashSoon(); renderApps(); if (!$('tab-dev').hidden) renderInspector(); };
  }
  function loadFlash(bytes, name) {
    if (bytes.length !== FLASH_SIZE) { setStatus('A flash image is exactly 2 MiB (2,097,152 bytes).', true); return; }
    useFlash(new Flash(bytes));
    saveFlashSoon();
    addLog('flash', 'Flash image loaded from ' + name);
    powerOn(null);
  }
  $('flashIn').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) loadFlash(new Uint8Array(await f.arrayBuffer()), f.name);
    e.target.value = '';
  });
  $('flashOut').addEventListener('click', () => download(new Blob([flash.bytes]), 'uvk1-flash.bin'));
  $('flashErase').addEventListener('click', () => {
    if (!confirm('Erase the whole flash, with every app and its settings?')) return;
    useFlash(new Flash());
    saveFlashSoon();
    addLog('flash', 'Flash erased');
    powerOn(null);
  });

  // ---- firmware ----
  function renderFw() {
    let ver = '';
    if (radio && radio.services.sys_version) { try { ver = radio.readStr(radio.services.sys_version, 24); } catch (e) { ver = ''; } }
    let ed = '';
    if (radio && radio.services.sys_edition) { try { ed = radio.readStr(radio.services.sys_edition, 24); } catch (e) { ed = ''; } }
    panel.setAttribute('firmware', 'F4HWN ' + (ed || 'Fusion'));
    const rows = [['Source', fwLabel], ['Edition', ed || 'unknown'], ['Version', ver || 'unknown'],
                  ['App API', radio ? `level ${radio.apiLevel}, ${radio.serviceCount} services` : '–'],
                  ['Overlay', radio ? '0x' + radio.vma.toString(16) : '–']];
    $('fwInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  }
  function loadElf(bytes, name) {
    try {
      const img = parseElf(bytes);
      fw = img; fwLabel = name;
      db.set('firmware', { img, name });
      addLog('firmware', 'Firmware loaded from ' + name);
      powerOn(null);
    } catch (e) { setStatus(e.message, true); }
  }
  $('elfIn').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) loadElf(new Uint8Array(await f.arrayBuffer()), f.name);
    e.target.value = '';
  });
  $('elfReset').addEventListener('click', () => { fw = globalThis.FW; fwLabel = 'built-in'; db.del('firmware'); addLog('firmware', 'Built-in firmware'); powerOn(null); });

  // ---- radio settings ----
  function applyModel() {
    const k5 = env.model === 'k5';
    panel.setAttribute('model', k5 ? 'k5' : 'k1');   // (the keys and their printing)
    panel.setAttribute('skin', panelSkin);
    // the bench's own name on its own panel; the other skins print their default nameplate
    if (panelSkin === 'workbench') panel.setAttribute('banner', k5 ? 'UV-K5 V3' : 'UV-K1');
    else panel.removeAttribute('banner');
    if (radio && radio.mode === 'main') radio.drawHost();
  }
  $('model').addEventListener('change', () => { env.model = $('model').value; applyModel(); saveSoon(); });
  $('panelSkin').addEventListener('change', () => { panelSkin = $('panelSkin').value; applyModel(); saveSoon(); });
  $('bat').addEventListener('input', () => {
    env.battery = parseFloat($('bat').value);
    $('batOut').textContent = env.battery.toFixed(2) + ' V';
    if (radio) { radio.setBattery(env.battery); if (radio.mode !== 'app') radio.drawHost(); }
    saveSoon();
  });
  $('bl').addEventListener('change', () => { env.blTimeoutS = Number($('bl').value); saveSoon(); });
  $('sav').addEventListener('change', () => { env.saverMode = $('sav').value; saveSoon(); });
  $('fsknoise').addEventListener('change', () => { env.fskNoise = Number($('fsknoise').value); saveSoon(); });
  $('call').addEventListener('input', () => { env.callsign = $('call').value; saveSoon(); });
  $('resume').addEventListener('change', saveSoon);
  // Off and on: the radio starts again, its clock from 0 (or from `already` ms, once).
  function powerCycle(already) {
    if (!radio) return;
    const r = radio.powerCycle();
    radio = null;
    env.uptime0 = already || 0;
    drawLcd(new Uint8Array(1024));
    setTimeout(() => { powerOn(r); env.uptime0 = 0; }, 600);
  }
  $('power').addEventListener('click', () => powerCycle(0));

  // ---- VFO and memories ----
  const mhz = (f) => (f / 100000).toFixed(5);
  const toF = (s) => Math.round(parseFloat(String(s).replace(',', '.')) * 100000);
  const toneVal = (t, c) => `${t || 0}:${t ? c || 0 : 0}`;
  function fillTones() {
    const opts = globalThis.RadioTones.toneOptions().map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    ['rxTone', 'txTone', 'sigTone'].forEach((id) => { $(id).innerHTML = opts; });
  }
  function renderVfo() {
    const v = env.vfo;
    $('mod').value = String(v.modulation || 0); $('bw').value = String(v.bandwidth || 0);
    $('rxTone').value = toneVal(v.rxCodeType, v.rxCode); $('txTone').value = toneVal(v.txCodeType, v.txCode);
    $('rev').checked = !!v.reverse;
    $('txlock').checked = !!v.txLock;
    $('rx').value = mhz(env.vfo.rx);
    $('txoff').value = ((env.vfo.txOffset || 0) / 100000).toString();
    $('pwr').value = String(env.vfo.power === undefined ? 2 : env.vfo.power);
    const tf = env.vfo.reverse ? env.vfo.rx : env.vfo.rx + (env.vfo.txOffset || 0);
    $('txNote').textContent = !env.txAllowed(tf) || (v.txLock && (tf < 13700000 || tf > 60000000)) ? 'Apps are told that transmitting is not allowed' + (v.txLock && env.txAllowed(tf) ? ': the TX lock refuses this frequency.' : '.')
      : (v.modulation || 0) !== 0 ? 'Apps are told that transmitting is not allowed: the firmware transmits in FM only.'
      : `The radio transmits on ${mhz(tf)} MHz` + (v.txCodeType ? ` with ${globalThis.RadioTones.toneName(v.txCodeType, v.txCode)}` : '') + '.';
  }
  $('rx').addEventListener('change', () => {
    const f = toF($('rx').value);
    if (f >= 1800000 && f <= 130000000) { env.vfo.rx = f; if (radio && radio.mode !== 'app') { radio.regs[0x38] = f & 0xFFFF; radio.regs[0x39] = f >>> 16; radio.drawHost(); } }
    renderVfo(); saveSoon();
  });
  $('txoff').addEventListener('change', () => { env.vfo.txOffset = toF($('txoff').value || 0) || 0; renderVfo(); saveSoon(); });
  $('pwr').addEventListener('change', () => { env.vfo.power = Number($('pwr').value); saveSoon(); });
  function vfoChanged() { renderVfo(); if (radio && radio.mode === 'main') radio.drawHost(); saveSoon(); }
  $('mod').addEventListener('change', () => { env.vfo.modulation = Number($('mod').value); vfoChanged(); });
  $('bw').addEventListener('change', () => { env.vfo.bandwidth = Number($('bw').value); vfoChanged(); });
  $('rev').addEventListener('change', () => { env.vfo.reverse = $('rev').checked; vfoChanged(); });
  $('txlock').addEventListener('change', () => { env.vfo.txLock = $('txlock').checked; vfoChanged(); });
  ['rxTone', 'txTone'].forEach((id) => $(id).addEventListener('change', () => {
    const [t, c] = $(id).value.split(':').map(Number), k = id === 'rxTone' ? 'rx' : 'tx';
    env.vfo[k + 'CodeType'] = t; env.vfo[k + 'Code'] = c; vfoChanged();
  }));
  $('txok').addEventListener('change', () => { renderVfo(); saveSoon(); });
  function renderMem() {
    const lists = env.listNames;
    $('mem').innerHTML = env.channels.map((c, i) => `<tr data-i="${i}">
      <td><input data-f="index" value="${c.index + 1}" inputmode="numeric" aria-label="Memory number"></td>
      <td><input data-f="freq" value="${mhz(c.freq)}" inputmode="decimal" aria-label="Frequency, MHz"></td>
      <td><input data-f="name" value="${esc(c.name)}" maxlength="10" aria-label="Name"></td>
      <td><select data-f="list" aria-label="Scan list"><option value="0">none</option>${lists.map((n, k) => `<option value="${k + 1}"${c.list === k + 1 ? ' selected' : ''}>${esc(n || 'L' + (k + 1))}</option>`).join('')}<option value="25"${c.list === 25 ? ' selected' : ''}>every</option></select></td>
      <td><button data-del="${i}" aria-label="Remove" data-tip="Remove this channel">✕</button></td></tr>`).join('');
  }
  $('mem').addEventListener('change', (e) => {
    const tr = e.target.closest('tr'), c = env.channels[Number(tr.dataset.i)], f = e.target.dataset.f;
    if (f === 'index') c.index = Math.max(0, Math.min(1023, parseInt(e.target.value, 10) - 1 || 0));
    else if (f === 'freq') c.freq = toF(e.target.value) || c.freq;
    else if (f === 'name') c.name = e.target.value.toUpperCase().slice(0, 10);
    else if (f === 'list') c.list = Number(e.target.value);
    env.channels.sort((x, y) => x.index - y.index);
    renderMem(); saveSoon();
  });
  $('mem').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    env.channels.splice(Number(b.dataset.del), 1);
    renderMem(); saveSoon();
  });
  $('memAdd').addEventListener('click', () => {
    const used = new Set(env.channels.map((c) => c.index));
    let i = 0; while (used.has(i)) i++;
    env.channels.push({ index: i, freq: env.vfo.rx, name: 'CH' + (i + 1), list: 0 });
    env.channels.sort((x, y) => x.index - y.index);
    renderMem(); saveSoon();
  });
  function parseLists() {
    const names = $('lists').value.split(',').map((x) => x.trim().toUpperCase().slice(0, 4));
    env.listNames = Array.from({ length: 24 }, (_, k) => names[k] || '');
  }
  $('lists').addEventListener('change', () => { parseLists(); renderMem(); saveSoon(); });
  function parseFm() {
    env.fmStations = $('fmst').value.split(',').map((x) => Math.round(parseFloat(x) * 10)).filter((x) => x > 600 && x < 1100).map((freq) => ({ freq }));
  }
  $('fmst').addEventListener('change', () => { parseFm(); saveSoon(); });

  // ---- on the air ----
  const KINDS = [];
  function buildKinds() {
    for (const p of globalThis.AIR_PRESETS || []) KINDS.push({ v: 'preset:' + p.key, label: p.label, freq: p.freq, dbm: p.dbm });
    KINDS.push({ v: 'cw', label: 'CW message', param: 'Text', def: 'CQ CQ DE F4HWN K' },
               { v: 'tone', label: 'Steady tone', param: 'Hz', def: '1000' },
               { v: 'dtmf', label: 'DTMF digits', param: 'Digits', def: '123A*#' },
               { v: 'carrier', label: 'Unmodulated carrier' },
               { v: 'wav', label: 'Audio file (FM audio)', file: true },
               { v: 'mic', label: 'Microphone (FM audio)' });
    $('sigKind').innerHTML = KINDS.map((k) => `<option value="${k.v}">${esc(k.label)}</option>`).join('');
  }
  function kindChanged() {
    const k = KINDS.find((x) => x.v === $('sigKind').value);
    $('sigFreq').value = mhz(k.freq || env.vfo.rx);
    if (k.dbm) $('sigDbm').value = k.dbm;
    $('sigParamL').hidden = !k.param;
    if (k.param) { $('sigParamName').textContent = k.param; $('sigParam').value = k.def; }
    $('sigFileL').hidden = !k.file;
  }
  $('sigKind').addEventListener('change', kindChanged);
  $('sigFile').addEventListener('change', () => { const f = $('sigFile').files[0]; $('sigFileName').textContent = f ? f.name : 'Choose an audio file'; });
  function renderSignals() {
    const list = air.signals;
    $('signals').innerHTML = list.length ? list.map((s) => `<li data-id="${s.id}">
        <input type="checkbox" data-en ${s.enabled ? 'checked' : ''} aria-label="On the air" data-tip="On the air or silent">
        <span class="nm">${esc(s.label)}${s.toneType ? ` <span class="badge">${globalThis.RadioTones.toneName(s.toneType, s.toneCode)}</span>` : ''}${s.mod ? ` <span class="badge">${['FM', 'AM', 'USB'][s.mod]}</span>` : ''}</span><span class="f">${mhz(s.freq)} MHz</span><span class="lv">${s.kind === 'remote' ? 'other tab' : s.dbm + ' dBm'}</span>
        <button data-tune data-tip="Tune the radio's VFO to this station">Tune</button>${s.kind === 'remote' ? '' : '<button data-del aria-label="Remove" data-tip="Take it off the air">✕</button>'}</li>`).join('')
      : '<li class="empty">Nothing on the air yet: add a station below.</li>';
    const peers = air.peers.size, nos = air.peerNo ? [...air.peers.keys()].map((id) => air.peerNo.get(id)).filter(Boolean).sort() : [];
    if (peers && nos.length) { $('peers').textContent = `This is Radio ${RADIO_NO}. On the same air: ` + nos.map((n) => 'Radio ' + n).join(', ') + ' (other tabs or windows). What one transmits, the others receive.'; return; }
    $('peers').textContent = peers ? `${peers} other radio${peers > 1 ? 's are' : ' is'} on the same air (another tab or window): what one transmits, the others receive.`
      : 'Open this page in a second tab or window: it is a second radio on the same air. What one transmits, the other receives. Both keep running in the background.';
  }
  air.onChange = () => { renderSignals(); saveSoon(); };
  $('signals').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const s = air.signals.find((x) => x.id === li.dataset.id);
    if (e.target.matches('[data-del]')) { if (s.mic) s.mic.stop(); air.remove(s.id); }
    else if (e.target.matches('[data-tune]')) { env.vfo.rx = s.freq; if (radio && radio.mode !== 'app') radio.drawHost(); renderVfo(); saveSoon(); }
    else if (e.target.matches('[data-en]')) { s.enabled = e.target.checked; saveSoon(); }
  });
  $('sigAdd').addEventListener('click', async () => {
    const k = KINDS.find((x) => x.v === $('sigKind').value);
    const freq = toF($('sigFreq').value), dbm = parseFloat($('sigDbm').value) || -80, t0 = (radio ? radio.T : 0) + 500;
    if (!(freq > 0)) { setStatus('Give the frequency in MHz.', true); return; }
    const [tt, tc] = $('sigTone').value.split(':').map(Number);
    const base = { freq, dbm, t0, toneType: tt, toneCode: tc, mod: Number($('sigMod').value) };
    if (k.v.startsWith('preset:')) air.add({ ...base, kind: 'preset', preset: k.v.slice(7), label: k.label });
    else if (k.v === 'cw') air.add({ ...base, kind: 'cw', text: $('sigParam').value || 'CQ', wpm: 18, hz: 700, label: 'CW: ' + ($('sigParam').value || 'CQ') });
    else if (k.v === 'tone') air.add({ ...base, kind: 'tone', hz: parseFloat($('sigParam').value) || 1000, label: 'Tone ' + (parseFloat($('sigParam').value) || 1000) + ' Hz' });
    else if (k.v === 'dtmf') air.add({ ...base, kind: 'dtmf', digits: $('sigParam').value.toUpperCase(), label: 'DTMF ' + $('sigParam').value.toUpperCase() });
    else if (k.v === 'carrier') air.add({ ...base, kind: 'carrier', label: 'Carrier' });
    else if (k.v === 'wav') {
      const f = $('sigFile').files[0];
      if (!f) { setStatus('Choose an audio file first.', true); return; }
      try {
        const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const buf = await new AC(1, 1, 48000).decodeAudioData(await f.arrayBuffer());
        const d = buf.getChannelData(0);
        air.add({ ...base, kind: 'wav', pcm: d, fs: buf.sampleRate, amp: 900, label: 'Audio: ' + f.name });
      } catch (e) { setStatus('This audio file cannot be decoded by the browser.', true); }
    } else if (k.v === 'mic') {
      try {
        speaker.start();
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        air.add({ ...base, kind: 'mic', mic: new Mic(speaker.ctx, stream, null), amp: 900, label: 'Microphone' });
        const s = air.signals[air.signals.length - 1];
        s.mic.timeMap = { wallOf: (t) => air.timeMap ? air.timeMap.wallOf(t) : 0 };
      } catch (e) { setStatus('The browser did not give access to the microphone.', true); }
    }
  });

  // ---- speaker ----
  function setIcon(btn, id) { btn.querySelector('use').setAttribute('href', '#' + id); }
  $('sound').addEventListener('click', () => {
    speaker.enabled = !speaker.enabled;
    if (speaker.enabled) speaker.start(); else if (speaker.oscGain) speaker.oscGain.gain.value = 0;
    $('sound').setAttribute('aria-pressed', String(speaker.enabled));
    setIcon($('sound'), speaker.enabled ? 'i-sound' : 'i-mute');
  });
  $('vol').addEventListener('input', () => { speaker.setVolume(parseFloat($('vol').value)); saveSoon(); });
  $('hearRx').addEventListener('change', () => { speaker.hearRx = $('hearRx').checked; saveSoon(); });
  $('hearTx').addEventListener('change', () => { speaker.hearTx = $('hearTx').checked; saveSoon(); });

  // ---- time ----
  $('speed').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    speed = Number(b.dataset.speed);
    $('speed').querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  });
  function togglePause() {
    paused = !paused;
    $('pause').setAttribute('aria-label', paused ? 'Resume' : 'Pause');
    $('pause').dataset.tip = paused ? 'Resume the radio (P)' : 'Pause the radio: its time stops (P)';
    $('pause').setAttribute('aria-pressed', String(paused));
    setIcon($('pause'), paused ? 'i-play' : 'i-pause');
  }
  $('pause').addEventListener('click', togglePause);

  // ---- sensor, GPS, debug ----
  $('amb').addEventListener('input', () => { $('ambOut').textContent = `${parseFloat($('amb').value).toFixed(1)} °C`; saveSoon(); });
  $('up').addEventListener('input', () => { $('upOut').textContent = `${$('up').value} min`; saveSoon(); });
  $('upGo').addEventListener('click', () => powerCycle(Number($('up').value) * 60000));
  ['heat', 'noise', 'gpsOn', 'lat', 'lon'].forEach((id) => $(id).addEventListener('change', saveSoon));
  $('gpsHere').addEventListener('click', () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition((p) => {
      $('lat').value = p.coords.latitude.toFixed(5); $('lon').value = p.coords.longitude.toFixed(5); $('gpsOn').checked = true; saveSoon();
    }, () => setStatus('The browser did not give the location.', true));
  });
  $('stop').addEventListener('click', () => { if (radio && radio.app) radio.exitApp(); renderApps(); });
  // the date and time in a saved file's name: KChat-2026-11-27_15-42-07.png (local time)
  function stamp() {
    const d = new Date(), z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}-${z(d.getMinutes())}-${z(d.getSeconds())}`;
  }
  function screenshot() {
    const name = radio && radio.app ? radio.app.h.name : 'radio';
    paintLcd(true);                                      // the screen as it is, settled
    canvas.toBlob((b) => download(b, name.replace(/[^\w-]+/g, '_') + '-' + stamp() + '.png'));
    lcdRepaint = true;
    setStatus('Screenshot saved.');
  }
  $('shot').addEventListener('click', screenshot);
  $('clearLog').addEventListener('click', () => { logItems.length = 0; renderLog(); });
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---- app services (System tab) ----
  const SVC = globalThis.SERVICE_INFO;
  let svcHow = 'all';
  function svcKind(name, how) {
    if (!radio) return how;
    const ptr = radio.services[name];
    return ptr === 0 || ptr === undefined ? 'absent' : how;
  }
  function renderServices() {
    if (!SVC || !radio) return;
    const q = $('svcFilter').value.trim().toLowerCase(), onlyUsed = $('svcUsed').checked;
    const kinds = { ...SVC.how, absent: ['Absent', 'Not in this firmware: the pointer is NULL'] };
    const counts = {};
    const rows = SVC.list.map(([name, group, sig, desc, how], i) => ({ i, name, group, sig, desc, kind: svcKind(name, how) }))
      .filter((r) => r.i < radio.serviceCount);
    for (const r of rows) counts[r.kind] = (counts[r.kind] || 0) + 1;
    $('svcCount').textContent = `${rows.length} services, API level ${radio.apiLevel}`;
    $('svcHow').innerHTML = [['all', 'All', rows.length]].concat(Object.keys(kinds).filter((k) => counts[k]).map((k) => [k, kinds[k][0], counts[k]]))
      .map(([k, label, n]) => `<button class="k-${k}" aria-pressed="${svcHow === k}" data-how="${k}" data-tip="${esc(k === 'all' ? 'Every service' : kinds[k][1])}">${esc(label)} <b>${n}</b></button>`).join('');
    const order = ['Display', 'Input and time', 'Audio', 'Radio (BK4819)', 'Transmit', 'Settings', 'Hand-off', 'Memories and VFO',
                   'Broadcast FM', 'Beam', 'Battery and backlight', 'Arithmetic', 'System', 'USB serial'];
    rows.sort((x, y) => (order.indexOf(x.group) - order.indexOf(y.group)) || (x.i - y.i));
    const shown = rows.filter((r) => (svcHow === 'all' || r.kind === svcHow) && (!onlyUsed || radio.uses[r.i]) &&
      (!q || r.name.includes(q) || r.desc.toLowerCase().includes(q) || r.group.toLowerCase().includes(q)));
    let html = '', group = null;
    for (const r of shown) {
      if (r.group !== group) { if (group !== null) html += '</div>'; group = r.group; html += `<div class="svc-group"><h4>${esc(group)}</h4>`; }
      const ptr = radio.services[r.name];
      html += `<details class="svc-row"><summary><code>${r.name}</code><span class="badge k-${r.kind}">${esc(kinds[r.kind][0])}</span><span class="uses" data-use="${r.i}">${radio.uses[r.i] || ''}</span></summary>
        <div class="svc-body"><code class="sig">${esc(r.sig)}</code><p>${esc(r.desc)}</p><p class="meta">${esc(kinds[r.kind][1])}. Table slot ${r.i}${!ptr ? '' : r.kind === 'fw' || r.kind === 'data' ? ', at 0x' + (ptr >>> 0).toString(16) + ' in the firmware' : ', standing in for the firmware function at 0x' + (ptr >>> 0).toString(16)}.</p></div></details>`;
    }
    if (group !== null) html += '</div>';
    $('svc').innerHTML = html || '<p class="hint">No service matches.</p>';
  }
  function refreshUses() {
    if (!radio || $('tab-system').hidden) return;
    document.querySelectorAll('#svc [data-use]').forEach((el) => { const n = radio.uses[Number(el.dataset.use)]; el.textContent = n ? String(n) : ''; });
  }
  $('svcFilter').addEventListener('input', renderServices);
  $('svcUsed').addEventListener('change', renderServices);
  $('svcHow').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { svcHow = b.dataset.how; renderServices(); } });

  // ======== developer tools ========
  const { GifWriter, wavBlob, Waterfall, Watcher } = globalThis.BenchExtras;
  const { elfInfo, symbolize } = globalThis.FirmwareElf;
  let appSyms = null;                                   // { name, funcs, matches }

  // Where a code address is: the app's own function, or the firmware's.
  function where(addr, appName) {
    if (!radio) return '0x' + (addr >>> 0).toString(16);
    const inApp = ((addr - radio.vma) >>> 0) < 0x1000;
    if (inApp) {
      const name = appName || (radio.app && radio.app.h.name);
      const s = appSyms && name && appSyms.name === name ? symbolize(appSyms.funcs, addr) : null;
      return s ? s.text : `app +0x${(addr - radio.vma).toString(16)}`;
    }
    const s = symbolize(fw.funcs, addr);
    return s ? s.text + ' (firmware)' : 'firmware 0x' + (addr >>> 0).toString(16);
  }
  function setSymbols(bytes, from) {
    try {
      const info = elfInfo(bytes);
      const main = info.funcs.find((f) => f[2] === 'app_main');
      if (!main || !radio || ((main[0] - radio.vma) >>> 0) >= 0x1000) throw new Error('This ELF is not an app built for this firmware\'s overlay.');
      // the app it belongs to: the installed app whose code matches the ELF's
      // the bytes the ELF puts at the overlay address (a segment may start below it)
      const seg = info.segments.find(([a, d]) => a <= radio.vma && radio.vma < a + d.length);
      const img = seg ? seg[1].subarray(radio.vma - seg[0]) : null;
      let name = null, matches = false;
      for (const h of flash.apps()) {
        const code = flash.code(h);
        if (img && img.length >= code.length && code.every((b, i) => b === img[i])) { name = h.name; matches = true; break; }
      }
      if (!name) name = radio.app ? radio.app.h.name : (info.symbols.app_main !== undefined ? '?' : '?');
      appSyms = { name, funcs: info.funcs, matches };
      addLog('symbols', `${info.funcs.length} function names for ${name} from ${from}` + (matches ? '' : ': its code differs from the installed app'));
      return appSyms;
    } catch (e) { setStatus(e.message, true); return null; }
  }
  $('symIn').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) setSymbols(new Uint8Array(await f.arrayBuffer()), f.name);
    e.target.value = '';
  });

  // ---- 1. watch a build folder ----
  const watcher = new Watcher(async (ev) => {
    if (ev.error) { $('devNote').textContent = 'Watching stopped: ' + (ev.error.message || ev.error); stopWatch(); return; }
    const bytes = new Uint8Array(await ev.app.arrayBuffer());
    const slot = install(bytes, ev.app.name);
    if (slot < 0) { $('devNote').textContent = `${ev.app.name} could not be installed: see the status line.`; return; }
    const h = flash.header(slot);
    let symNote = 'no .elf next to it';
    if (ev.elf) { const sy = setSymbols(new Uint8Array(await ev.elf.arrayBuffer()), ev.elf.name); if (sy) symNote = `${sy.funcs.length} functions from ${ev.elf.name}` + (sy.matches ? '' : ' (older than the .app?)'); }
    const t = new Date(ev.app.lastModified).toLocaleTimeString();
    $('devNote').textContent = `${h.name} ${h.version}, built ${t}, in slot ${slot + 1}; ${symNote}.`;
    if ($('devRestart').checked && radio && !ev.first) {
      if (radio.app) radio.exitApp();
      radio.launch(slot);
      setStatus(`New build of ${h.name} started.`);
      renderApps();
    } else if (ev.first && radio && $('devRestart').checked) {
      if (radio.app) radio.exitApp();
      radio.launch(slot);
      renderApps();
    }
  });
  function stopWatch() { watcher.stop(); $('devBadge').textContent = 'not watching'; $('devBadge').classList.remove('on'); $('watchStop').hidden = true; }
  async function startWatch(kind) {
    try {
      const name = kind === 'dir' ? await watcher.pickFolder() : await watcher.pickFile();
      $('devBadge').textContent = 'watching ' + name; $('devBadge').classList.add('on'); $('watchStop').hidden = false;
      addLog('install', 'Watching ' + name + ' for new builds');
    } catch (e) { if (e.name !== 'AbortError') setStatus('The browser did not give access: ' + (e.message || e), true); }
  }
  if (!Watcher.supported()) {
    ['watchDir', 'watchFile'].forEach((id) => { $(id).disabled = true; });
    $('devNote').textContent = 'Watching needs Chrome or Edge on a computer. Install with the Install button and load symbols by hand.';
  } else {
    if (typeof window.showDirectoryPicker !== 'function') $('watchDir').disabled = true;
    $('watchDir').addEventListener('click', () => startWatch('dir'));
    $('watchFile').addEventListener('click', () => startWatch('file'));
    $('watchStop').addEventListener('click', stopWatch);
  }

  // ---- 5. inspect an app: its slot, its saved settings, the flash bytes ----
  let insSlot = -1, hexAddr = 0x102000;
  const hex2 = (b) => b.toString(16).padStart(2, '0').toUpperCase();
  function renderInspector() {
    const apps = flash.apps();
    const sel = $('insApp');
    if (insSlot < 0 || !flash.header(insSlot)) insSlot = apps.length ? apps[0].slot : -1;
    sel.innerHTML = apps.map((h) => `<option value="${h.slot}"${h.slot === insSlot ? ' selected' : ''}>${h.slot + 1}. ${esc(h.name)}</option>`).join('');
    const h = insSlot >= 0 ? flash.header(insSlot) : null;
    if (!h) { $('insInfo').innerHTML = '<dt>Slot</dt><dd>no app</dd>'; $('insCfg').innerHTML = ''; renderHex(); return; }
    const base = flash.base(h.slot), bad = flash.verify(h), why = radio ? radio.check(h) : null;
    const flags = [h.flags & 2 ? 'screen saver' : '', h.flags & 4 ? 'exit to main' : '', h.flags & 8 ? 'saves its screen' : '', (h.flags >> 8) & 15 ? 'shortcut ' + ((h.flags >> 8) & 15) : ''].filter(Boolean).join(', ') || 'none';
    const caps = [h.caps & 1 ? 'FM' : '', h.caps & 4 ? 'BEAM (retired)' : '', h.caps & 8 ? 'SYSINFO' : '', h.caps & 16 ? 'BEAM2' : '', h.caps & 32 ? 'config proxy' : '', h.caps & 64 ? 'serial' : ''].filter(Boolean).join(', ') || 'none';
    const proxy = flash.proxyOf(h, (t) => !radio || !radio.check(t));
    const rows = [
      ['Slot', `${h.slot + 1}, flash 0x${base.toString(16)}`], ['App', `${h.name} ${h.version}`],
      ['Code', `${h.codeSize} B, CRC ${bad === 'code' ? 'wrong' : 'good'}, entry +0x${h.entry.toString(16)}, linked at 0x${h.vma.toString(16)}`],
      ['Assets', h.assetSize ? `${h.assetSize} B, CRC ${bad === 'assets' ? 'wrong' : 'good'}` : 'none'],
      ['Needs', `API level ${h.apiMin}; ${caps}`], ['Flags', flags],
      ['Runs here', why ? 'no: ' + why : h.vma !== (radio && radio.vma) ? 'no: built for another firmware' : 'yes'],
    ];
    if (proxy) rows.push(['Config proxy', proxy.ok ? `edits ${proxy.len} B of ${new TextDecoder().decode(proxy.name).replace(/\0.*$/s, '')}'s assets at +${proxy.off}` : 'target not installed']);
    $('insInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    const cfg = flash.read(base + 0x40, 16), owner = new TextDecoder().decode(flash.read(base + 0x50, 16)).replace(/[\0\xff].*$/s, '');
    const ownerOk = !owner || owner === h.name;
    $('insCfgNote').textContent = cfg.every((b) => b === 0xFF) ? '(none saved: the app uses its defaults)' : ownerOk ? '' : `(saved by ${owner}: ${h.name} reads FF)`;
    $('insCfg').innerHTML = Array.from(cfg).map((b, i) => `<input value="${hex2(b)}" maxlength="2" aria-label="Byte ${i}" data-i="${i}">`).join('');
    renderHex();
  }
  function renderHex() {
    const a = hexAddr >>> 0, d = flash.read(a, 256);
    let out = '';
    for (let r = 0; r < 16; r++) {
      const row = d.subarray(r * 16, r * 16 + 16);
      out += (a + r * 16).toString(16).padStart(6, '0').toUpperCase() + '  ' + Array.from(row).map(hex2).join(' ') + '  ' +
             Array.from(row).map((b) => b >= 32 && b < 127 ? String.fromCharCode(b) : '.').join('') + '\n';
    }
    $('hexView').textContent = out;
    $('hexAddr').value = '0x' + a.toString(16).toUpperCase();
  }
  $('insApp').addEventListener('change', () => { insSlot = Number($('insApp').value); hexAddr = flash.base(insSlot); renderInspector(); });
  $('insCfgSave').addEventListener('click', () => {
    const h = flash.header(insSlot); if (!h) return;
    const bytes = new Uint8Array([...document.querySelectorAll('#insCfg input')].map((x) => parseInt(x.value, 16) & 255));
    flash.bytes.set(bytes, flash.base(h.slot) + 0x40);
    flash.bytes.set(flash.bytes.slice(flash.base(h.slot) + 20, flash.base(h.slot) + 36), flash.base(h.slot) + 0x50);
    flash.changed();
    setStatus(`Settings of ${h.name} written` + (radio && radio.app && radio.app.slot === h.slot ? ': the app reads them at its next start.' : '.'));
    renderInspector();
  });
  $('insCfgErase').addEventListener('click', () => {
    const h = flash.header(insSlot); if (!h) return;
    flash.bytes.fill(0xFF, flash.base(h.slot) + 0x40, flash.base(h.slot) + 0x60);
    flash.changed(); setStatus(`Settings of ${h.name} erased.`); renderInspector();
  });
  $('insCfg').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^0-9a-f]/gi, '').toUpperCase(); });
  $('hexAddr').addEventListener('change', () => { const v = parseInt($('hexAddr').value, 16); if (v >= 0 && v < 0x200000) hexAddr = v & ~15; renderHex(); });
  $('hexPrev').addEventListener('click', () => { hexAddr = Math.max(0, hexAddr - 256); renderHex(); });
  $('hexNext').addEventListener('click', () => { hexAddr = Math.min(0x200000 - 256, hexAddr + 256); renderHex(); });
  $('hexJump').addEventListener('change', () => { if (insSlot >= 0) { hexAddr = flash.base(insSlot) + Number($('hexJump').value); renderHex(); } });

  // ---- 6. waterfall and the received audio to WAV ----
  const wf = new Waterfall($('wf'));
  let wfLast = 0;
  function wfScale() {
    if (!radio) return;
    const f = radio.tuned(), half = wf.spanHz / 2 / 10;
    $('wfLo').textContent = mhz(f - half); $('wfMid').textContent = mhz(f) + ' MHz'; $('wfHi').textContent = mhz(f + half);
  }
  function wfTick(now) {
    if (!radio || $('tab-air').hidden || now - wfLast < 90) return;
    wfLast = now;
    const T = radio.T;
    wf.line(radio.tuned(), (f) => air.rssi(f, T));
    wfScale();
  }
  $('wfSpan').addEventListener('change', () => { wf.spanHz = Number($('wfSpan').value); wfScale(); });
  $('wf').addEventListener('click', (e) => {
    if (!radio) return;
    const r = $('wf').getBoundingClientRect(), x = (e.clientX - r.left) * $('wf').width / r.width;
    const f = Math.round(wf.freqAt(radio.tuned(), x) / 125) * 125;   // 1.25 kHz steps
    env.vfo.rx = f;
    if (radio.mode !== 'app') { radio.regs[0x38] = f & 0xFFFF; radio.regs[0x39] = f >>> 16; radio.drawHost(); }
    renderVfo(); saveSoon();
    setStatus(`VFO tuned to ${mhz(f)} MHz` + (radio.mode === 'app' ? ' (the running app keeps its own tuning until it reads rx_freq again).' : '.'));
  });
  let wav = null;                                        // { chunks, n, start }
  const WAV_RATE = 16000;
  $('recRx').addEventListener('click', () => {
    if (!wav) {
      if (!radio) return;
      wav = { chunks: [], n: 0, t: radio.T };
      $('recRx').textContent = 'Stop and save the WAV'; $('recRx').classList.add('accent');
    } else {
      const all = new Int16Array(wav.n); let o = 0;
      for (const c of wav.chunks) { all.set(c, o); o += c.length; }
      download(wavBlob(all, WAV_RATE), 'received-' + mhz(radio ? radio.tuned() : 0) + 'MHz-' + stamp() + '.wav');
      wav = null;
      $('recRx').textContent = 'Record what the radio hears'; $('recRx').classList.remove('accent'); $('recRxNote').textContent = '';
    }
  });
  function wavTick(T0, T1) {
    if (!wav || !radio || T1 <= T0) return;
    const n = Math.floor((T1 - wav.t) * WAV_RATE / 1000) - wav.n;
    if (n <= 0) return;
    const c = new Int16Array(n), f = radio.tuned();
    for (let i = 0; i < n; i++) {
      const T = wav.t + (wav.n + i) * 1000 / WAV_RATE;
      c[i] = Math.max(-32768, Math.min(32767, (air.sample(f, T) - 2048) * 12));
    }
    wav.chunks.push(c); wav.n += n;
    $('recRxNote').textContent = `${(wav.n / WAV_RATE).toFixed(1)} s on ${mhz(f)} MHz`;
    if (wav.n > WAV_RATE * 600) $('recRx').click();      // 10 minutes at most
  }

  // ---- 4. the screen as an animated GIF ----
  let gif = null;                                       // { frames: [{lcd, t}], t0 }
  function toggleGif() {
    if (!gif) {
      gif = { frames: [{ lcd: lastLcd.slice(), t: performance.now() }], t0: performance.now() };
      $('rec').setAttribute('aria-pressed', 'true'); setIcon($('rec'), 'i-stop');
      $('rec').dataset.tip = 'Stop and save the GIF (R)';
      return;
    }
    const g = gif; gif = null;
    $('rec').setAttribute('aria-pressed', 'false'); setIcon($('rec'), 'i-rec');
    $('rec').dataset.tip = 'Record the screen as an animated GIF (R); press again to save it (at most 2 minutes: then it is saved by itself)';
    const k = 3, m = 6, W = 128 * k + 2 * m, H = 64 * k + 2 * m;
    const [fg, bg] = lcdColors();
    const enc = new GifWriter(W, H, [bg, fg]);
    g.frames.push({ lcd: null, t: performance.now() });
    for (let i = 0; i < g.frames.length - 1; i++) {
      const lcd = g.frames[i].lcd, px = new Uint8Array(W * H);
      for (let p = 0; p < 8; p++) for (let x = 0; x < 128; x++) {
        const b = lcd[p * 128 + x];
        if (!b) continue;
        for (let bit = 0; bit < 8; bit++) if (b & (1 << bit)) {
          const y0 = m + (p * 8 + bit) * k, x0 = m + x * k;
          for (let yy = 0; yy < k; yy++) px.fill(1, (y0 + yy) * W + x0, (y0 + yy) * W + x0 + k);
        }
      }
      enc.frame(px, (g.frames[i + 1].t - g.frames[i].t) / 10);
    }
    const name = radio && radio.app ? radio.app.h.name : 'radio';
    download(enc.finish(), name.replace(/[^\w-]+/g, '_') + '-' + stamp() + '.gif');
    setStatus(`GIF saved: ${g.frames.length - 1} frames, ${((performance.now() - g.t0) / 1000).toFixed(1)} s.`);
  }
  function gifTick() {
    if (!gif) return;
    const last = gif.frames[gif.frames.length - 1].lcd;
    let same = true;
    for (let i = 0; i < 1024; i++) if (last[i] !== lastLcd[i]) { same = false; break; }
    if (!same) gif.frames.push({ lcd: lastLcd.slice(), t: performance.now() });
    if (gif.frames.length > 3000 || performance.now() - gif.t0 > 120000) toggleGif();
  }
  $('rec').addEventListener('click', toggleGif);

  // ---- 2b. the profiler ----
  let busyRef = null;
  function profTick() {
    if (!radio) return;
    const now = { T: radio.T, b: radio.busyMs };
    if (busyRef && now.T > busyRef.T) {
      const pct = Math.max(0, Math.min(100, (now.b - busyRef.b) * 100 / (now.T - busyRef.T)));
      $('busyBar').style.width = pct.toFixed(0) + '%';
      $('busyPct').textContent = radio.mode === 'app' ? pct.toFixed(pct < 10 ? 1 : 0) + ' %' : '–';
    }
    busyRef = now;
    const prof = radio.profile;
    if (!prof) return;
    const by = new Map(); let total = 0;
    for (const [pc, n] of prof) {
      const w = where(pc).replace(/\+0x[0-9a-f]+/, '');
      by.set(w, (by.get(w) || 0) + n); total += n;
    }
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 14);
    $('prof').innerHTML = top.map(([name, n]) => {
      const pct = n * 100 / total, fwSide = / \(firmware\)$|^firmware /.test(name);
      return `<li><span class="nm"><code>${esc(name.replace(' (firmware)', ''))}</code>${fwSide ? '<span class="badge k-fw">firmware</span>' : '<span class="badge k-emu">app</span>'}</span>
        <span class="bar"><i style="width:${pct.toFixed(1)}%"></i></span><b>${pct.toFixed(1)} %</b></li>`;
    }).join('') || '<li class="hint">Collecting…</li>';
    $('profNote').textContent = `${total} samples (one every 997 instructions)` + (appSyms && radio.app && appSyms.name === radio.app.h.name ? `, names from ${appSyms.name}'s ELF.` : radio.app ? '. Load the app\'s .elf for its function names.' : '.');
  }
  $('profBtn').addEventListener('click', () => {
    if (!radio) return;
    if (radio.profile) { radio.profile = null; $('profBtn').textContent = 'Start'; $('profBtn').classList.remove('accent'); }
    else { radio.profile = new Map(); $('profBtn').textContent = 'Stop'; $('profBtn').classList.add('accent'); $('prof').innerHTML = '<li class="hint">Collecting…</li>'; }
  });

  // ---- 3. the USB serial port: a terminal and a bridge to a real port ----
  // three views of the bytes: text, hexadecimal, and KISS frames decoded as AX.25
  const SER_MODES = ['text', 'hex', 'kiss'], SER_NEXT = { text: 'Hex', hex: 'KISS', kiss: 'Text' };
  let serMode = 'text', serBuf = [];
  function ax25(f) {
    const call = (o) => {
      let c = '';
      for (let i = 0; i < 6; i++) { const ch = f[o + i] >> 1; if (ch > 32) c += String.fromCharCode(ch); }
      const ssid = (f[o + 6] >> 1) & 15;
      return c + (ssid ? '-' + ssid : '');
    };
    if (f.length < 16) return null;
    const dst = call(0), src = call(7), path = [];
    let o = 14, last = f[13] & 1;
    while (!last && o + 7 <= f.length && path.length < 8) { path.push(call(o) + (f[o + 6] & 0x80 ? '*' : '')); last = f[o + 6] & 1; o += 7; }
    if (f[o] !== 0x03 || f[o + 1] !== 0xF0) return `${src}>${dst}${path.length ? ',' + path.join(',') : ''} (control 0x${(f[o] || 0).toString(16)})`;
    const info = Array.from(f.slice(o + 2)).map((b) => b >= 32 && b < 127 ? String.fromCharCode(b) : '·').join('');
    return `${src}>${dst}${path.length ? ',' + path.join(',') : ''}: ${info}`;
  }
  function kissView(bytes) {
    const lines = []; let cur = null;
    for (const b of bytes) {
      if (b === 0xC0) { if (cur && cur.length) lines.push(cur); cur = []; continue; }
      if (cur) cur.push(b);
    }
    return lines.map((fr) => {
      const d = []; for (let i = 0; i < fr.length; i++) { if (fr[i] === 0xDB && i + 1 < fr.length) { d.push(fr[i + 1] === 0xDC ? 0xC0 : fr[i + 1] === 0xDD ? 0xDB : fr[i + 1]); i++; } else d.push(fr[i]); }
      const cmd = d[0], port = cmd >> 4, kind = cmd & 15;
      if (kind !== 0) return `[port ${port}] command ${kind}, ${d.length - 1} bytes`;
      return `[port ${port}] ` + (ax25(d.slice(1)) || `${d.length - 1} bytes, not AX.25`);
    }).join('\n') || 'No complete KISS frame yet (frames are C0 ... C0).';
  }
  function serRender() {
    const view = serMode === 'hex' ? serBuf.map((b) => b.toString(16).padStart(2, '0')).join(' ')
               : serMode === 'kiss' ? kissView(serBuf)
               : serBuf.map((b) => b === 10 || b === 13 ? '\n' : b >= 32 && b < 127 ? String.fromCharCode(b) : '·').join('');
    const el = $('serOut'), atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
    el.textContent = view || 'Nothing received from the app yet.';
    if (atEnd) el.scrollTop = el.scrollHeight;
    $('serStats').textContent = `${serial.stats.fromApp} bytes from the app, ${serial.stats.toApp} to it` + (serial.bridge ? ', bridged to a serial port' : '');
    $('serHost').checked = serial.host;
    $('serBridge').textContent = serial.bridge ? 'Disconnect the serial port' : 'Connect a serial port';
  }
  serial.onAppWrite = (b) => { serBuf.push(...b); if (serBuf.length > 8192) serBuf.splice(0, serBuf.length - 8192); serDirty = true; };
  serial.onChange = () => serRender();
  let serDirty = false;
  setInterval(() => { if (serDirty && !$('tab-dev').hidden) { serDirty = false; serRender(); } }, 250);
  $('serHost').addEventListener('change', () => serial.setHost($('serHost').checked));
  $('serMode').addEventListener('click', () => {
    serMode = SER_MODES[(SER_MODES.indexOf(serMode) + 1) % 3];
    $('serMode').textContent = SER_NEXT[serMode];
    $('serModeNow').textContent = { text: 'text', hex: 'hexadecimal', kiss: 'KISS frames decoded' }[serMode];
    serRender();
  });
  $('serClear').addEventListener('click', () => { serBuf = []; serRender(); });
  $('serSend').addEventListener('click', () => {
    const t = $('serIn').value;
    let bytes;
    if (/^\s*hex:/i.test(t)) bytes = t.replace(/^\s*hex:/i, '').trim().split(/[\s,]+/).filter(Boolean).map((x) => parseInt(x, 16) & 255);
    else bytes = Array.from(new TextEncoder().encode(t + ({ cr: '\r', lf: '\n', crlf: '\r\n', none: '' }[$('serEnd').value])));
    serial.send(bytes);
    $('serIn').value = '';
    serRender();
  });
  $('serIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('serSend').click(); } });
  if (!globalThis.UsbSerial.UsbSerial.bridgeSupported()) { $('serBridge').disabled = true; $('serBridge').dataset.tip = 'Needs Chrome or Edge on a computer (Web Serial)'; }
  $('serBridge').addEventListener('click', async () => {
    try {
      if (serial.bridge) await serial.disconnectBridge();
      else await serial.connectBridge(Number($('serBaud').value));
    } catch (e) { if (e.name !== 'NotFoundError') setStatus('The serial port could not be opened: ' + (e.message || e), true); }
    serRender();
  });

  // ---- 4. install as an app (a hosted copy: a service worker needs http or https) ----
  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('install').hidden = false; renderInstall(); });
  window.addEventListener('appinstalled', () => { installEvent = null; $('install').hidden = true; renderInstall(); });
  function renderInstall() {
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    $('installNote').textContent = standalone ? 'Running as an installed app.'
      : installEvent ? 'Ready: use the install button in the top bar, or here.'
      : location.protocol === 'file:' ? 'Opened as a file: browsers install only pages served over http or https. Put the files of the zip on a web server (GitHub Pages, or "python3 -m http.server" in the folder) and open that address.'
      : /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'On an iPhone or iPad: Share, then Add to Home Screen.'
      : 'The browser offers it in its menu (Install app), or here once it is ready.';
    $('installBtn').disabled = !installEvent;
  }
  async function doInstall() { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice; installEvent = null; $('install').hidden = true; renderInstall(); }
  $('install').addEventListener('click', doInstall);
  $('installBtn').addEventListener('click', doInstall);
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(() => {});

  // ---- help ----
  function openHelp() { const d = $('helpDlg'); if (!d.open) d.showModal(); }
  $('help').addEventListener('click', openHelp);
  $('helpClose').addEventListener('click', () => $('helpDlg').close());
  $('helpDlg').addEventListener('click', (e) => { if (e.target === $('helpDlg')) $('helpDlg').close(); });

  // ---- screen look ----
  function renderLcdOpts() {
    document.querySelectorAll('#swatches button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === lcdOpt.color)));
    $('lcdInvert').checked = lcdOpt.invert; $('lcdGrid').checked = lcdOpt.grid; $('lcdSmooth').checked = !!lcdOpt.smooth;
  }
  function setLcd(k, v) { lcdOpt[k] = v; renderLcdOpts(); lcdRepaint = true; saveSoon(); }
  $('swatches').addEventListener('click', (e) => { const b = e.target.closest('button[data-color]'); if (b) setLcd('color', b.dataset.color); });
  $('lcdInvert').addEventListener('change', () => setLcd('invert', $('lcdInvert').checked));
  $('lcdGrid').addEventListener('change', () => setLcd('grid', $('lcdGrid').checked));
  $('lcdSmooth').addEventListener('change', () => setLcd('smooth', $('lcdSmooth').checked));

  // ---- tabs (bottom bar on a phone) ----
  function showTab(name) {
    document.querySelectorAll('#tabs [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== 'tab-' + name; });
    if (name === 'system') renderServices();
    if (name === 'dev') { renderInspector(); serRender(); }
    if (name === 'system') renderInstall();
    if (name === 'air') wfScale();
    try { localStorage.setItem('uvk1bench.tab', name); } catch (e) { /* ignore */ }
  }
  const bottomNav = window.matchMedia('(max-width: 1000px)');
  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[role=tab]');
    if (!b) return;
    showTab(b.dataset.tab);
    // on a phone the section is below the radio: bring it up
    if (bottomNav.matches) document.querySelector('.panel-col').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = [...document.querySelectorAll('#tabs [role=tab]')], i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault(); e.stopPropagation();
    const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    n.focus(); showTab(n.dataset.tab);
  }, true);
  try { const t = localStorage.getItem('uvk1bench.tab'); if (t && $('tab-' + t)) showTab(t); } catch (e) { /* ignore */ }

  $('top').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

  // ---- tooltips: data-tip, shown on hover with a mouse ----
  const tip = $('tip');
  let tipEl = null;
  if (window.matchMedia('(hover: hover)').matches) {
    document.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-tip]');
      if (el === tipEl) return;
      tipEl = el;
      if (!el) { tip.hidden = true; return; }
      tip.textContent = el.dataset.tip;
      tip.hidden = false;
      const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      let x = r.left + r.width / 2 - w / 2, y = r.bottom + 8;
      if (y + h > innerHeight - 8) y = r.top - h - 8;
      x = Math.max(8, Math.min(innerWidth - w - 8, x));
      tip.style.left = x + 'px'; tip.style.top = y + 'px';
    });
    document.addEventListener('mousedown', () => { tip.hidden = true; tipEl = null; });
    window.addEventListener('scroll', () => { tip.hidden = true; tipEl = null; }, { passive: true });
  }

  // For tests and the console: the live objects.
  window.bench = { get radio() { return radio; }, air, speaker, env,
    // for tests and scripts: install one of the apps built into the page, by name (no network needed)
    addBuiltIn(name) { const a = (globalThis.BUNDLED_APPS || []).find((x) => x.name === name); return a ? install(b64bytes(a.data), 'the page') : -1; },
    get catalog() { return cat; } };

  // ---- start ----
  async function boot() {
    $('model').value = env.model; $('panelSkin').value = panelSkin; $('bat').value = env.battery; $('batOut').textContent = env.battery.toFixed(2) + ' V';
    $('bl').value = String(env.blTimeoutS); $('sav').value = env.saverMode; $('fsknoise').value = String(env.fskNoise || 0); $('call').value = env.callsign;
    if (S0.resume !== undefined) $('resume').checked = S0.resume;
    if (S0.txok !== undefined) $('txok').checked = S0.txok;
    if (S0.lists) $('lists').value = S0.lists;
    if (S0.fm) $('fmst').value = S0.fm;
    if (S0.vol !== undefined) { $('vol').value = S0.vol; speaker.setVolume(S0.vol); }
    if (S0.hearRx !== undefined) { $('hearRx').checked = S0.hearRx; speaker.hearRx = S0.hearRx; }
    if (S0.hearTx !== undefined) { $('hearTx').checked = S0.hearTx; speaker.hearTx = S0.hearTx; }
    if (S0.amb) $('amb').value = S0.amb;
    if (S0.up) $('up').value = S0.up;
    if (S0.heat) $('heat').value = S0.heat;
    if (S0.noise !== undefined) $('noise').checked = S0.noise;
    if (S0.gpsOn !== undefined) $('gpsOn').checked = S0.gpsOn;
    if (S0.lat) $('lat').value = S0.lat;
    if (S0.lon) $('lon').value = S0.lon;
    $('ambOut').textContent = `${parseFloat($('amb').value).toFixed(1)} °C`;
    $('upOut').textContent = `${$('up').value} min`;
    env.uptime0 = 0;                                    // a real power-on starts the clock at 0
    if (S0.lcd) Object.assign(lcdOpt, S0.lcd);
    if (!LCD_SETS[lcdOpt.color]) lcdOpt.color = 'g';
    if (lcdOpt.smooth === undefined || lcdOpt.ghost !== undefined) lcdOpt.smooth = false;
    delete lcdOpt.ghost;
    renderLcdOpts();
    fillTones();
    parseLists(); parseFm(); applyModel(); renderVfo(); renderMem();
    buildKinds(); kindChanged();
    fitLcd();
    window.addEventListener('resize', fitLcd);

    const stored = await db.get(FLASH_KEY);
    if (stored && stored.length === FLASH_SIZE) useFlash(new Flash(new Uint8Array(stored)));
    else {
      useFlash(new Flash());                             // a new radio holds no apps (v29): add them from the catalogs
      saveFlashSoon();
    }
    readOfficial();                                      // the official catalog: from GitHub, or kept, or built in
    const fwStored = await db.get('firmware');
    if (fwStored && fwStored.img) { fw = fwStored.img; fwLabel = fwStored.name; }

    await air.loadPresets(globalThis.AIR_PRESETS || []);
    if (S0.signals) for (const s of S0.signals) air.add({ ...s, t0: 0 });
    else air.add({ kind: 'preset', preset: 'aprs', label: (globalThis.AIR_PRESETS[0] || {}).label, freq: 14480000, dbm: -88, t0: 1500 });
    air.onFsk = (pkt, t) => { if (radio) radio.fskReceive(pkt, t); };
    air.radioNo = RADIO_NO;
    air.speedOf = () => (paused ? 0 : speed);
    $('radioNo').textContent = 'Radio ' + RADIO_NO;
    document.title = (RADIO_NO > 1 ? `Radio ${RADIO_NO}: ` : '') + 'UV-K1 app bench';
    air.connect();
    renderSignals();
    powerOn(null);
    rafPending = true;
    requestAnimationFrame((t) => frame(t));
  }
  boot();
})();
