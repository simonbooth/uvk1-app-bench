/*! uv-kui 0.1.0 - a UV-K1 / UV-K5 front panel web component (<uv-radio>). Built from
 *  https://github.com/simonbooth/uv-kui by tools/build.mjs - edit the sources, not this file. */
(function () {
'use strict';

// ---- src/keys.js ----
// The radio's keys: the firmware's key codes (KEY_Code_t - the same numbers in F4HWN, our firmware, the
// F4HWN viewer protocol and AT+KEY) and each model's printed labels.
//
// UP / DOWN are the K5 V3 / matrix names of the two arrow keys' places: on a UV-K1 they are ◀ and ▶ (the
// firmware applies its own arrow setting to them, as to the physical keys).

const KEY = Object.freeze({
  0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9,
  MENU: 10, UP: 11, DOWN: 12, EXIT: 13, STAR: 14, F: 15, PTT: 16, SIDE2: 17, SIDE1: 18,
});

const KEY_NAMES = Object.freeze(Object.fromEntries(Object.entries(KEY).map(([n, c]) => [c, n])));

/** The keys a model's keypad shows, and their printed labels. */
const MODELS = Object.freeze({
  k1: {
    name: 'UV-K1',
    palette: 'white',
    // printed beside the digit: the function, and under it the letters
    sub: { 1: 'Band', 2: 'A/B', 3: 'V/M', 4: 'FC', 5: 'WX', 6: 'H/L', 7: 'VOX', 8: 'R', 9: 'Call',
           STAR: 'Scan', 0: 'FM', F: 'F' },
    abc: { 1: '.,?', 2: 'abc', 3: 'def', 4: 'ghi', 5: 'jkl', 6: 'mno', 7: 'pqrs', 8: 'tuv', 9: 'wxyz' },
    arrows: { UP: '‹', DOWN: '›' },
    // the F key's big character is # on the K1 (F printed small beside it)
    main: { F: '#' },
  },
  k5: {
    name: 'UV-K5',
    palette: 'orange',
    // sub-labels: printed beside the digit, white
    sub: { 1: 'Band', 2: 'A/B', 3: 'VFO MR', 4: 'FC', 5: 'NOAA', 6: 'H/M/L', 7: 'VOX', 8: 'R', 9: 'Call',
           STAR: 'Scan', 0: 'FM', F: '#' },
    // as printed: these on two lines
    subLines: { 3: 'VFO\nMR', 5: 'NO\nAA', 6: 'H/\nM/L' },
    arrows: { UP: '▲', DOWN: '▼' },
    // the letters printed in the corner of M, ▲, ▼, EXIT (DTMF A-D)
    letters: { MENU: 'A', UP: 'B', DOWN: 'C', EXIT: 'D' },
  },
});

/** A PC keyboard event's radio key (null: none). Shift: a long press. */
function keyFromKeyboard(e, model) {
  const k = e.key;
  if (/^[0-9]$/.test(k)) return k;
  if (e.code && /^Digit[0-9]$/.test(e.code)) return e.code.slice(5);   // (Shift+digit on some layouts)
  if (e.code && /^Numpad[0-9]$/.test(e.code)) return e.code.slice(6);
  switch (k) {
    case 'Enter': case 'm': case 'M': return 'MENU';
    case 'Escape': case 'Backspace': return 'EXIT';
    case '*': return 'STAR';
    case '#': case 'f': case 'F': return 'F';
    case 'F1': return 'SIDE1';
    case 'F2': return 'SIDE2';
    case 'ArrowUp': return 'UP';
    case 'ArrowDown': return 'DOWN';
    case 'ArrowLeft': return model === 'k1' ? 'UP' : null;
    case 'ArrowRight': return model === 'k1' ? 'DOWN' : null;
  }
  if (e.code === 'NumpadMultiply') return 'STAR';
  return null;
}

// ---- src/lcd.js ----
// The radio's 128 x 64 LCD (ST7565): its buffer in the display's own order and a canvas renderer.
//
// The buffer ("st7565-pages"): 1024 bytes, 8 pages of 128 columns top to bottom (page 0 the status line),
// a column's byte its 8 rows, bit 0 the top - pixel (x, y) is bit (y & 7) of byte (y >> 3) * 128 + x.
// Our firmware sends it as is (AT+SCREEN, the SCREEN topic's blocks); F4HWN's viewer protocol sends rows,
// converted by setRowBlock().

const WIDTH = 128;
const HEIGHT = 64;
const BYTES = 1024;
/** A dot's width / height: the radios' LCD dots are taller than wide - 4:5, as UV Studio's viewer draws them
 *  (the screen 1.6:1, not 2:1). */
const PIXEL_ASPECT = 0.8;

/** LCD colour sets (UV Studio's k5viewer COLOR_SETS): the glass and a lit pixel; `dark` the same with the backlight
 *  off where the set has its own (olive's), else they're dimmed (lcdColors). */
const PALETTES = Object.freeze({
  grey:   { bg: '#e5e0ec', on: '#2a213f' },
  orange: { bg: '#ffc125', on: '#41310a' },
  olive:  { bg: '#93bf5c', on: '#14240c', dark: { bg: '#394d2d', on: '#000000' } },
  white:  { bg: '#eef0ec', on: '#1b1d1f' },
});

function getPixel(buf, x, y) {
  return (buf[(y >> 3) * WIDTH + x] >> (y & 7)) & 1;
}

function setPixel(buf, x, y, on) {
  const i = (y >> 3) * WIDTH + x, b = 1 << (y & 7);
  buf[i] = on ? buf[i] | b : buf[i] & ~b;
}

/** Native blocks (the SCREEN topic): <k> <8 bytes> each - block k is bytes k * 8 .. k * 8 + 7. */
function applyPageBlocks(buf, payload) {
  for (let i = 0; i + 9 <= payload.length; i += 9) {
    const k = payload[i];
    if (k < 128) buf.set(payload.subarray(i + 1, i + 9), k * 8);
  }
}

/** One F4HWN viewer block: row k >> 1, columns (k & 1) * 64 on - 8 bytes of 8 pixels, LSB first. */
function setRowBlock(buf, k, px) {
  const y = k >> 1, x0 = (k & 1) * 64;
  for (let j = 0; j < 8; j++)
    for (let b = 0; b < 8; b++)
      setPixel(buf, x0 + j * 8 + b, y, (px[j] >> b) & 1);
}

const rgb = (c) => (c[0] === '#' ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : c.match(/\d+/g).slice(0, 3).map(Number));
const css = (c) => `rgb(${c.map(Math.round).join(',')})`;
const mixRgb = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
// the backlight off: 45 % darker, half the colour - a lit LCD without its light
const dim = (c) => { const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]; return c.map((v) => (l + (v - l) * 0.5) * 0.55); };

/** A palette's colours as drawn, [r, g, b] each: { bg: the glass, on: a lit dot, off: an unlit dot's faint trace
 *  (the grid's cells) } - for the backlight on or off, inverted or not. For hosts drawing the screen elsewhere too
 *  (a GIF, a thumbnail) in the panel's colours. */
function lcdColors(palette = 'grey', { invert = false, backlight = true } = {}) {
  const p = typeof palette === 'string' ? (PALETTES[palette] || PALETTES.grey) : palette;
  let bg = rgb(p.bg), on = rgb(p.on);
  if (!backlight) [bg, on] = p.dark ? [rgb(p.dark.bg), rgb(p.dark.on)] : [dim(bg), dim(on)];
  if (invert) [bg, on] = [on, bg];
  return { bg, on, off: mixRgb(bg, on, 0.06) };
}

const BORDER = 2;                  // the glass around the dots, in dots (as on the radio: 2 all round)
const GAP = 0.12;                  // the grid: the gap between dots, of a dot's pitch (as the radio's glass)
const LEVELS = 8;                // smooth: a fading pixel drawn in one of this many shades
const RISE_MS = 60, FALL_MS = 140; // smooth: an LCD's response - a pixel darkens faster than it clears
const INK_MS = 110;                // smooth: the colours' change (the backlight, the palette)

/** Draws a buffer on a canvas as LCD dots, 4:5 (PIXEL_ASPECT). The canvas is drawn at the size it is shown at
 *  (fit() - CSS width times the device pixel ratio). Dots of 3 device px or more: edges on whole device pixels,
 *  every gap one even crisp line; smaller: the gaps part-pixel (anti-aliased), each the same faint line - rounding
 *  them would make them uneven. Never scaled by the browser after - that drops some gaps and doubles others.
 *  Options (setOptions): grid - the hairline gaps (default on); invert - light dots on a dark panel; backlight -
 *  false: the glass unlit (drawn, so a screenshot has it); smooth - pixels fade in and out as a real LCD's do, and
 *  the colours change gradually (draw() then returns true while still changing). */
class LcdRenderer {
  constructor(canvas, { palette = 'grey', grid = true, invert = false, smooth = false, backlight = true } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = { grid, invert, smooth, backlight };
    canvas.width = WIDTH * 4;   // (until fit(): the screen's shape for the layout)
    canvas.height = Math.round(this.#height(canvas.width));
    this.level = new Float32Array(WIDTH * HEIGHT);   // smooth: each pixel's shown darkness, 0..1
    this.lastT = 0;
    this.shown = null;   // smooth: the colours as shown now ({ bg, on, off }, fading to #inks())
    this.setPalette(palette);
  }

  setPalette(p) {
    this.palette = p;
  }

  setOptions(o) {
    if ('smooth' in o && !o.smooth !== !this.opts.smooth) this.lastT = 0;   // (switched: start from the buffer, not a fade from blank)
    Object.assign(this.opts, o);
  }

  /** The screen's height for a width: 64 dots and the border, each dot (width / 132) / PIXEL_ASPECT tall. */
  #height(w) { return (w / (WIDTH + 2 * BORDER)) * (HEIGHT + 2 * BORDER) / PIXEL_ASPECT; }

  /** The colours to draw in: [panel, lit, an unlit dot's trace] - fading there when smooth (moving: not yet). */
  #inks(dt) {
    const target = lcdColors(this.palette, this.opts);
    let moving = false;
    if (!this.shown || !dt) this.shown = target;
    else {
      const a = 1 - Math.exp(-dt / INK_MS), next = {};
      for (const k of ['bg', 'on', 'off']) {
        const c = mixRgb(this.shown[k], target[k], a);
        const near = c.every((v, i) => Math.abs(v - target[k][i]) < 0.5);
        next[k] = near ? target[k] : c;
        moving ||= !near;
      }
      this.shown = next;
    }
    return { inks: [css(this.shown.bg), css(this.shown.on), css(this.shown.off)], moving };
  }

  /** The canvas's pixels to its shown size; true if they changed (draw again). */
  fit() {
    // (the content's width: a skin's border or padding on the canvas is not drawn on)
    const s = getComputedStyle(this.canvas), px = (v) => parseFloat(v) || 0;
    const css = this.canvas.getBoundingClientRect().width - px(s.borderLeftWidth) - px(s.borderRightWidth)
      - px(s.paddingLeft) - px(s.paddingRight);
    if (css <= 0) return false;
    const w = Math.round(css * (globalThis.devicePixelRatio || 1)), h = Math.round(this.#height(w));
    if (w === this.canvas.width && h === this.canvas.height) return false;
    this.canvas.width = w;
    this.canvas.height = h;
    return true;
  }

  /** Draws buf; true when smooth and pixels are still fading (draw again next frame). */
  draw(buf, now = globalThis.performance?.now() ?? 0) {
    const { width: w, height: h } = this.canvas, ctx = this.ctx;
    // each dot's edges, the border's dots in from each side
    // the grid: big dots - whole device pixels, a crisp gap of GAP of the pitch (1 px at least); small ones - the
    // dots where they fall and the gap GAP of the pitch, part-pixels, so every gap the same faint line
    const pitch = w / (WIDTH + 2 * BORDER);
    const crisp = !this.opts.grid || pitch >= 3;
    const at = crisp ? Math.round : (v) => v;
    const xs = Array.from({ length: WIDTH + 1 }, (_, x) => at(((x + BORDER) * w) / (WIDTH + 2 * BORDER)));
    const ys = Array.from({ length: HEIGHT + 1 }, (_, y) => at(((y + BORDER) * h) / (HEIGHT + 2 * BORDER)));
    const gap = !this.opts.grid ? 0 : crisp ? Math.max(1, Math.round(pitch * GAP)) : pitch * GAP;
    const rect = (p, x, y) => p.rect(xs[x], ys[y], xs[x + 1] - xs[x] - gap, ys[y + 1] - ys[y] - gap);

    // each pixel's shade: 0 (clear) .. LEVELS (lit); without smooth just the bit
    const lv = this.level, smooth = this.opts.smooth && this.lastT;
    // (after a settled draw: one frame's step - the time since, idle, isn't fading time)
    const dt = smooth ? (this.settled ? 16 : Math.min(250, now - this.lastT)) : 0;
    const up = 1 - Math.exp(-dt / RISE_MS), down = 1 - Math.exp(-dt / FALL_MS);
    this.lastT = this.opts.smooth ? now || 1 : 0;
    const ink = this.#inks(dt), [bg, on, off] = ink.inks;
    let moving = ink.moving;
    const paths = Array.from({ length: LEVELS + 1 }, () => new Path2D());
    for (let y = 0; y < HEIGHT; y++)
      for (let x = 0; x < WIDTH; x++) {
        const i = y * WIDTH + x, target = getPixel(buf, x, y);
        if (!smooth) lv[i] = target;
        else if (lv[i] !== target) {
          lv[i] += (target - lv[i]) * (target ? up : down);
          if (Math.abs(target - lv[i]) < 0.02) lv[i] = target;
          else moving = true;
        }
        rect(paths[Math.round(lv[i] * LEVELS)], x, y);
      }

    // the border: glass as an unlit dot's (with the grid, its trace colour); the grid's hairlines only between the
    // dots - and one round them, so the edge dots look as the rest
    ctx.fillStyle = gap ? off : bg;
    ctx.fillRect(0, 0, w, h);
    if (gap) {
      ctx.fillStyle = bg;
      ctx.fillRect(xs[0] - gap, ys[0] - gap, xs[WIDTH] - xs[0] + gap, ys[HEIGHT] - ys[0] + gap);
      ctx.fillStyle = off;
      ctx.fill(paths[0]);
    }
    const [c0, c1] = [rgb(gap ? off : bg), rgb(on)];
    for (let k = 1; k <= LEVELS; k++) {
      ctx.fillStyle = k === LEVELS ? on : css(mixRgb(c0, c1, k / LEVELS));
      ctx.fill(paths[k]);
    }
    this.settled = !moving;
    return moving;
  }
}

// ---- src/skins/parts.js ----
// Pieces the skins share: keys (by the model's labels), the side keys, LEDs. A skin is
// { html(model, opts) -> markup, css } - the markup must hold one <canvas> (the LCD) and a [data-key]
// button per key; opts: { firmware, banner } (attributes' text, already defaults applied by the skin).


const NAV = ['MENU', 'UP', 'DOWN', 'EXIT'];
const PAD_4 = ['1', '2', '3', 'STAR', '4', '5', '6', '0', '7', '8', '9', 'F'];   // the radios' own (4 x 3)
const PAD_3 = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'STAR', '0', 'F'];   // a phone's (3 x 4)

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

const LOCK = '<svg class="lock" viewBox="0 0 10 12" aria-hidden="true"><rect x="1.5" y="5" width="7" height="6" rx="1"/>' +
  '<path d="M3 5V3.5a2 2 0 0 1 4 0V5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

const chevron = (left) => `<svg class="chevron" viewBox="0 0 10 16" aria-hidden="true"><path d="${left ? 'M8 1 2 8l6 7' : 'M2 1l6 7-6 7'}"/></svg>`;

/** The big character on a key. */
function mainLabel(model, key) {
  const m = MODELS[model];
  if (model === 'k1' && (key === 'UP' || key === 'DOWN')) return chevron(key === 'UP');
  if (model === 'k5' && key === 'MENU') return 'M';
  return esc(key === 'STAR' ? '*' : m.main?.[key] ?? m.arrows[key] ?? key);
}

/**
 * A key. style 'real': the model's own printing (K1: function and letters beside the digit; K5: the function
 * beside it, A-D tags); 'stack': the function under the digit, one line, the letters in the corner.
 */
function keyButton(model, key, { cls = '', style = 'real' } = {}) {
  const m = MODELS[model];
  const sub = m.sub[key], abc = m.abc?.[key], lock = key === 'F' ? LOCK : '';
  let subHtml = '';
  if (sub !== undefined) {
    if (style === 'stack') subHtml = `<span class="sub">${lock}${esc(sub)}</span>`;
    else if (model === 'k1') subHtml = `<span class="sub"><b>${lock}${esc(sub)}</b>${abc ? `<small>${esc(abc)}</small>` : ''}</span>`;
    else subHtml = `<span class="sub">${esc(m.subLines?.[key] ?? sub)}${lock}</span>`;
  }
  // the third printing (K1 letters "abc", K5 DTMF "A"-"D"): 'real' places it as the radio does; 'stack' in the
  // key's top-right corner (.abc), so every skin shows it
  let letter = '';
  if (style === 'real') letter = m.letters?.[key] ? `<span class="letter">${esc(m.letters[key])}</span>` : '';
  else if (abc || m.letters?.[key]) letter = `<span class="abc">${esc(abc ?? m.letters[key])}</span>`;
  return `<button class="key ${cls}" data-key="${key}" aria-label="${key}" tabindex="-1">` +
    `<span class="main">${mainLabel(model, key)}</span>${subHtml}${letter}</button>`;
}

const keys = (model, list, opts) => list.map((k) => keyButton(model, k, typeof opts === 'function' ? opts(k) : opts)).join('');

const SIDE_KEYS = `
  <div class="side">
    <button class="side-key ptt" data-key="PTT" aria-label="PTT" tabindex="-1"><span>PTT</span></button>
    <button class="side-key s1" data-key="SIDE1" aria-label="SIDE1" tabindex="-1"><span>S1</span></button>
    <button class="side-key s2" data-key="SIDE2" aria-label="SIDE2" tabindex="-1"><span>S2</span></button>
  </div>`;

// ---- the power / volume knob and the flashlight, flat (the skins without a radio top; the real skin draws
// its own). data-ctl: uv-radio works them - the knob: wheel, drag, click for off / on; the flashlight: click.

// F4HWN's flashlight blink and SOS (... --- ...) as keyframes: SOS on / off in units of a 30-unit cycle
const SOS = (() => {
  const seq = [1, 1, 1, 1, 1, 3, 3, 1, 3, 1, 3, 3, 1, 1, 1, 1, 1, 1];   // on, off, on, off ... (3 = a dash or a gap)
  let t = 0, k = '';
  seq.forEach((u, i) => { k += `${(t / 30 * 100).toFixed(2)}% { opacity: ${i % 2 ? 0 : 1}; } `; t += u; });
  return `@keyframes uv-sos { ${k} ${(t / 30 * 100).toFixed(2)}%, 100% { opacity: 0; } }`;
})();
const FLASH_KEYFRAMES = `@keyframes uv-blink { 0% { opacity: 1; } 50% { opacity: 0; } }\n${SOS}`;

const POWER_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v6"/><path d="M4.4 3.8a5.5 5.5 0 1 0 7.2 0"/></svg>';
const TORCH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.5h6l-1.5 3v5h-3v-5z"/><path d="M4.5 4.5h7v2h-7z"/>' +
  '<path class="rays" d="M8 .5v2M3.3 1.8l1.2 1.5M12.7 1.8l-1.2 1.5"/></svg>';

const KNOB_FLAT = `<button class="ctl knob" data-ctl="knob" aria-label="Power and volume: wheel or drag to turn, click for off / on" tabindex="-1">${POWER_ICON}<span class="vol"><i></i></span></button>`;
const FLASH_FLAT = `<button class="ctl flashlight" data-ctl="flashlight" aria-label="Flashlight" tabindex="-1">${TORCH_ICON}</button>`;

/** Their looks; colours from --uv-ctl-bg, --uv-ctl-fg, --uv-ctl-border, --uv-ctl-on (a skin sets them). */
const FLAT_CTLS_CSS = `
.ctl { display: inline-flex; align-items: center; justify-content: center; gap: .8cqw; height: var(--uv-ctl-h, 5.4cqw);
  padding: 0 1.4cqw; border-radius: calc(var(--uv-ctl-h, 5.4cqw) / 2); background: var(--uv-ctl-bg, #2c3237);
  border: .2cqw solid var(--uv-ctl-border, #3b4249); color: var(--uv-ctl-fg, #e9ecef); }
.ctl svg { width: calc(var(--uv-ctl-h, 5.4cqw) * .55); height: calc(var(--uv-ctl-h, 5.4cqw) * .55); fill: none; stroke: currentColor;
  stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: none; }
.ctl.knob { cursor: ew-resize; touch-action: none; }
.ctl .vol { display: block; width: calc(var(--uv-ctl-h, 5.4cqw) * 1.5); height: calc(var(--uv-ctl-h, 5.4cqw) * .22);
  border-radius: 1cqw; background: rgba(255,255,255,.14); overflow: hidden; }
.ctl .vol i { display: block; height: 100%; width: calc(var(--uv-vol, 50) * 1%); background: currentColor; border-radius: inherit; }
.ctl.flashlight .rays { opacity: 0; }
:host([flashlight]:not([flashlight="off"])) .ctl.flashlight { color: var(--uv-ctl-on, #ffd84a); border-color: currentColor;
  box-shadow: 0 0 1.6cqw color-mix(in srgb, var(--uv-ctl-on, #ffd84a) 55%, transparent); }
:host([flashlight]:not([flashlight="off"])) .ctl.flashlight .rays { opacity: 1; }
:host([flashlight="blink"]) .ctl.flashlight svg { animation: uv-blink 1s step-end infinite; }
:host([flashlight="sos"]) .ctl.flashlight svg { animation: uv-sos 6s step-end infinite; }
:host([power="off"]) .ctl.knob { color: #e5534b; }
:host([power="off"][flashlight]) .ctl.flashlight { color: var(--uv-ctl-fg, #e9ecef); border-color: var(--uv-ctl-border, #3b4249); box-shadow: none; }
:host([power="off"][flashlight]) .ctl.flashlight .rays { opacity: 0; }
:host([power="off"]) .ctl.flashlight svg { animation: none; }
${FLASH_KEYFRAMES}
`;

// one diffuser over the three (as on the radio: a single RGB LED's lens) - lit together they mix: red + green amber
const LEDS ='<span class="leds"><span class="lens"><i class="led rx"></i><i class="led tx"></i><i class="led chg"></i></span></span>';

/** Side keys as tabs sticking out of the body's left edge (the radio-shaped skins). */
const SIDE_TABS_CSS = `
.side { position: absolute; left: 0; top: 0; bottom: 0; width: 9cqw; }
.side-key { position: absolute; left: 0; width: 9cqw; border-radius: 2.2cqw 0 0 2.2cqw; display: flex; align-items: center;
  justify-content: center; padding-right: 2cqw; font-weight: 700; font-size: 2.4cqw; line-height: 1; letter-spacing: .1em; }
.side-key span { writing-mode: vertical-rl; transform: rotate(180deg); }
.side-key.down { filter: brightness(1.25); transform: translateX(.6cqw); }
.body { position: relative; z-index: 1; margin-left: 7cqw; }
`;

// ---- src/skins/real.js ----
// skin="real": the radios as they look (the UV-K1: gunmetal, black side grips, a white screen; the UV-K5:
// black, an orange screen in a screwed bezel), each with its own key layout and printing.



const PACK = '<div class="pack" aria-hidden="true"></div>';   // battery="extended": the long pack under the body

// the top: the antenna, the flashlight, the power / volume knob (data-ctl: uv-radio works them)
const CROWN = `
    <div class="crown">
      <i class="antenna"><i class="collar"></i></i>
      <button class="flashlight" data-ctl="flashlight" aria-label="Flashlight" tabindex="-1"><i class="beam"></i></button>
      <button class="knob" data-ctl="knob" aria-label="Power and volume: turn (wheel, drag), click for on / off" tabindex="-1"></button>
    </div>`;


function k1(o) {
  return `
  <div class="radio real k1 ${o.battery === 'extended' ? 'ext' : ''}">${SIDE_KEYS}${CROWN}
    <div class="body">
      <i class="rail left"></i><i class="rail right"></i>
      <i class="screw tl"></i><i class="screw tr"></i><i class="screw bl"></i><i class="screw br"></i>
      <div class="plate"><span class="banner">${esc(o.banner)}</span>${LEDS}</div>
      <div class="bezel"><canvas part="lcd"></canvas></div>
      <div class="strip"><span class="label fw">${esc(o.firmware)}</span><span class="mic">MIC<i class="hole"></i></span></div>
      <div class="nav">${keys('k1', NAV)}</div>
      <div class="pad">${keys('k1', PAD_4)}</div>
    </div>${PACK}
  </div>`;
}

function k5(o) {
  return `
  <div class="radio real k5 ${o.battery === 'extended' ? 'ext' : ''}">${SIDE_KEYS}${CROWN}
    <div class="body">
      <div class="top">${LEDS}<div class="strip"><span class="label fw">${esc(o.firmware)}</span></div></div>
      <div class="bezel">${'<i class="screw"></i>'.repeat(4)}<canvas part="lcd"></canvas></div>
      <div class="upper">
        ${keyButton('k5', 'MENU', { cls: 'm' })}<div class="plate"><span class="banner">${esc(o.banner)}</span></div>
        ${keyButton('k5', 'UP', { cls: 'arrow' })}<div class="bar"></div>
        ${keyButton('k5', 'DOWN', { cls: 'arrow' })}<div class="bar"></div>
        ${keyButton('k5', 'EXIT', { cls: 'exit' })}
      </div>
      <div class="microw"><span class="mic">MIC<i class="hole"></i></span></div>
      <div class="pad">${keys('k5', PAD_4)}</div>
    </div>${PACK}
  </div>`;
}

const real = {
  banner: (model) => `UV-KUI | ${MODELS[model].name}`,
  html: (model, o) => (model === 'k5' ? k5(o) : k1(o)),
  css: SIDE_TABS_CSS + `
/* ---- the extended battery: a plain black block under the body, nearly its width (both models) ---- */
.real .pack { display: none; }
.real.ext .pack { display: block; position: relative; z-index: 0; margin: -7cqw 3.5cqw 0 10.5cqw; height: 30cqw;
  border-radius: 0 0 4.5cqw 4.5cqw; background: linear-gradient(90deg, #0b0b0c, #1f1f21 20%, #252527 50%, #1f1f21 80%, #0b0b0c);
  box-shadow: 0 1.6cqw 3cqw rgba(0,0,0,.45), inset 0 -.6cqw 0 rgba(255,255,255,.04); }

/* ---- the top: antenna, flashlight, power / volume knob (the side keys start below it) ---- */
.real .crown { position: relative; height: 34cqw; margin-left: 7cqw; }
.real .side { top: 34cqw; }
.real .antenna { position: absolute; left: 17cqw; bottom: 0; width: 5.6cqw; height: 34cqw; border-radius: 2.8cqw 2.8cqw .5cqw .5cqw;
  background: linear-gradient(90deg, #0d0d0e, #36363a 45%, #121213); }
.real .antenna .collar { position: absolute; left: -2.3cqw; bottom: 0; width: 10.2cqw; height: 8cqw; border-radius: 1.6cqw 1.6cqw 0 0;
  background: repeating-linear-gradient(#18181a 0 1cqw, #2a2a2d 1cqw 1.6cqw); box-shadow: inset .5cqw 0 .8cqw rgba(255,255,255,.06); }
.real .knob { position: absolute; right: 15cqw; bottom: 0; width: 13cqw; height: 9.5cqw; cursor: ns-resize; touch-action: none;
  border-radius: 1.8cqw 1.8cqw .4cqw .4cqw; box-shadow: inset 0 -1.3cqw 0 #23527f, inset 0 .4cqw 0 rgba(255,255,255,.12);
  background: repeating-linear-gradient(90deg, #0f0f10 0 .8cqw, #3d3d41 .8cqw 1.5cqw) calc(var(--uv-vol, 50) * .045cqw) 0 / auto,
    #1b1b1d; }
.real .knob::after { content: ''; position: absolute; left: 50%; top: -1.6cqw; width: 6cqw; height: 1.8cqw; translate: -50% 0;
  border-radius: 1cqw 1cqw 0 0; background: linear-gradient(90deg, #111, #444 50%, #111); }
.real .flashlight { position: absolute; left: 41cqw; bottom: 0; width: 9cqw; height: 3cqw; border-radius: 1cqw 1cqw 0 0;
  background: linear-gradient(#bdbbb5, #77756f); box-shadow: inset 0 .3cqw 0 rgba(255,255,255,.5); }
.real .flashlight::before { content: ''; position: absolute; inset: .6cqw 2cqw 0; border-radius: .6cqw .6cqw 0 0; background: #e8e8e2;
  box-shadow: inset 0 .3cqw .5cqw rgba(0,0,0,.35); }
.real .beam { position: absolute; left: 50%; bottom: 100%; width: 70cqw; height: 32cqw; translate: -50% 0; pointer-events: none;
  clip-path: polygon(46% 100%, 54% 100%, 100% 0, 0 0); opacity: 0;
  background: radial-gradient(ellipse 60% 100% at 50% 100%, rgba(255,252,225,.95), rgba(255,250,210,.35) 45%, rgba(255,250,210,0) 80%); }
:host([flashlight]:not([flashlight="off"])) .flashlight::before { background: #fffef5; box-shadow: 0 0 2cqw 1cqw rgba(255,252,220,.9); }
:host([flashlight="on"]) .beam, :host([flashlight=""]) .beam { opacity: 1; }
:host([flashlight="blink"]) .beam, :host([flashlight="blink"]) .flashlight::before { animation: uv-blink 1s step-end infinite; }
:host([flashlight="blink"]) .beam { opacity: 1; }
:host([flashlight="sos"]) .beam, :host([flashlight="sos"]) .flashlight::before { animation: uv-sos 6s step-end infinite; }
${FLASH_KEYFRAMES}
:host([power="off"]) .beam { display: none; }
:host([power="off"][flashlight]) .flashlight::before { background: #e8e8e2; box-shadow: inset 0 .3cqw .5cqw rgba(0,0,0,.35); animation: none; }

/* ---- UV-K1 ---- */
.k1 { font-family: "Helvetica Neue", Arial, system-ui, sans-serif; }
.k1 .side-key { background: linear-gradient(90deg, #0e0e0f, #262628); color: #b9b9b9; box-shadow: -.4cqw .6cqw 1cqw rgba(0,0,0,.4); }
.k1 .ptt { top: 34cqw; height: 26cqw; background: repeating-linear-gradient(#141415 0 1.4cqw, #262628 1.4cqw 2.2cqw); color: #e2e2e2; }
.k1 .s1 { top: 63cqw; height: 10cqw; }
.k1 .s2 { top: 76cqw; height: 10cqw; }
.k1 .body { padding: 5cqw 8cqw 8cqw; border-radius: 5cqw 5cqw 7cqw 7cqw;
  background: linear-gradient(90deg, #4c4b48, #7c7a75 14%, #8f8d88 50%, #7c7a75 86%, #4c4b48);
  box-shadow: 0 2cqw 5cqw rgba(0,0,0,.45), inset 0 .4cqw 0 rgba(255,255,255,.18); }
.k1 .rail { position: absolute; top: 16cqw; bottom: 9cqw; width: 4.4cqw; background: linear-gradient(90deg, #0b0b0c, #232325); border-radius: 2cqw; }
.k1 .rail.left { left: 1.2cqw; } .k1 .rail.right { right: 1.2cqw; transform: scaleX(-1); }
.k1 .screw { position: absolute; width: 3.6cqw; height: 3.6cqw; border-radius: 50%;
  background: radial-gradient(circle at 40% 35%, #e0dccf, #908a7c 55%, #4d483f); box-shadow: 0 .2cqw .4cqw rgba(0,0,0,.6); }
.k1 .screw.tl { left: 2.4cqw; top: 6.5cqw; } .k1 .screw.tr { right: 2.4cqw; top: 6.5cqw; }
.k1 .screw.bl { left: 2.4cqw; bottom: 22cqw; } .k1 .screw.br { right: 2.4cqw; bottom: 22cqw; }
.k1 .plate { position: relative; height: 8.5cqw; margin: 0 3cqw 3cqw; border-radius: 1.6cqw; display: flex; align-items: center;
  justify-content: center; background: linear-gradient(#2c2c2e, #0f0f10); color: #ececec; font-style: italic; font-weight: 800;
  font-size: 3.9cqw; letter-spacing: .05em; white-space: pre; box-shadow: inset 0 .3cqw 0 rgba(255,255,255,.08), 0 .3cqw .6cqw rgba(0,0,0,.4); }
.k1 .plate .leds { position: absolute; right: 2.5cqw; display: flex; }
.k1 .bezel { margin: 0 5cqw; padding: 3.5cqw; border-radius: 2.6cqw; background: #0d0d0e;
  box-shadow: 0 0 0 .7cqw #a29f99, 0 .8cqw 1.4cqw rgba(0,0,0,.5); }
.k1 canvas { border-radius: .5cqw; }
.k1 .strip { margin: 2.6cqw 5cqw 0; height: 5cqw; padding: .7cqw; gap: 2cqw; border-radius: .8cqw; display: flex; align-items: stretch;
  background: linear-gradient(#e2e1dc, #b8b6b0); color: #2d2d2d; }
.k1 .strip .label { flex: 1; min-width: 0; padding: 0 1.4cqw; border-radius: .5cqw; display: flex; align-items: center;
  background: linear-gradient(#eceae5, #d3d1cb); box-shadow: inset 0 .2cqw .4cqw rgba(0,0,0,.18);
  font: 2.7cqw Georgia, "Times New Roman", serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.k1 .strip .mic { display: flex; align-items: center; gap: 1.2cqw; padding-right: .6cqw; font-size: 2.2cqw; font-weight: 700;
  letter-spacing: .12em; color: #4a4946; }
.k1 .strip .hole { width: 2.2cqw; height: 2.2cqw; border-radius: 50%; background: radial-gradient(circle at 50% 40%, #000 45%, #3b3a37);
  box-shadow: 0 .15cqw 0 rgba(255,255,255,.6); }
.k1 .nav { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.6cqw; margin-top: 4.5cqw; }
.k1 .pad { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.4cqw 2.6cqw; margin-top: 3cqw; }
.k1 .key { gap: .9cqw; color: #f4f4f4; background: linear-gradient(#3b3b3e, #1d1d1f); border: .45cqw solid #aeaca7;
  border-radius: 2.2cqw; box-shadow: 0 .5cqw 0 #3a3936, inset 0 .3cqw 0 rgba(255,255,255,.1); }
.k1 .key.down { box-shadow: 0 .1cqw 0 #3a3936; }
.k1 .nav .key { height: 9.5cqw; } .k1 .nav .main { font-size: 3.3cqw; font-weight: 600; }
.k1 .chevron { display: block; width: 3cqw; height: 5cqw; fill: none; stroke: currentColor; stroke-width: 1.4;
  stroke-linecap: round; stroke-linejoin: round; }
.k1 .pad .key { height: 10.5cqw; }
.k1 .pad .main { font-size: 5.6cqw; font-weight: 400; }
.k1 .sub { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.05; }
.k1 .sub b { font-size: 2.4cqw; font-weight: 500; display: inline-flex; align-items: center; gap: .3cqw; }
.k1 .sub small { font-size: 2.1cqw; color: #cfcfcf; }
.k1 .lock { width: 2cqw; height: 2.4cqw; fill: currentColor; }

/* ---- UV-K5 ---- */
.k5 { font-family: "Helvetica Neue", Arial, system-ui, sans-serif; }
.k5 .side-key { background: linear-gradient(90deg, #111, #2a2a2c); color: #bdbdbd; box-shadow: -.4cqw .6cqw 1cqw rgba(0,0,0,.4); }
.k5 .ptt { top: 67.6cqw; height: 30cqw; background: repeating-linear-gradient(#18181a 0 1.4cqw, #29292c 1.4cqw 2.2cqw); color: #e2e2e2; }
.k5 .s1 { top: 100.6cqw; height: 11cqw; }
.k5 .s2 { top: 114.6cqw; height: 11cqw; }
.k5 .body { padding: 4cqw 6cqw 7cqw; border-radius: 7cqw 7cqw 9cqw 9cqw;
  background: linear-gradient(#232325, #121213); box-shadow: 0 2cqw 5cqw rgba(0,0,0,.5), inset 0 .4cqw 0 rgba(255,255,255,.05); }
.k5 .top { display: flex; align-items: center; gap: 3cqw; height: 5.6cqw; margin: 0 1cqw 2cqw; }
.k5 .top .leds { display: flex; flex: none; }
.k5 .strip { flex: 1; min-width: 0; height: 100%; padding: .6cqw; gap: 2cqw; border-radius: .9cqw; display: flex; align-items: stretch;
  background: linear-gradient(#2a2a2d, #18181a); box-shadow: inset 0 .2cqw 0 rgba(255,255,255,.06); }
.k5 .strip .label { flex: 1; min-width: 0; padding: 0 1.4cqw; border-radius: .5cqw; display: flex; align-items: center;
  background: linear-gradient(#eceae5, #d3d1cb); box-shadow: inset 0 .2cqw .4cqw rgba(0,0,0,.18); color: #2d2d2d;
  font: 2.7cqw Georgia, "Times New Roman", serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.k5 .microw { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.4cqw; height: 4cqw; margin-top: 2.5cqw; }
.k5 .mic { grid-column: 4; justify-self: center; display: flex; align-items: center; gap: 1.2cqw; font-size: 2.2cqw; font-weight: 700;
  letter-spacing: .12em; color: #9a9aa0; }
.k5 .hole { width: 2.2cqw; height: 2.2cqw; border-radius: 50%; background: radial-gradient(circle at 50% 40%, #000 45%, #3b3a37);
  box-shadow: 0 .15cqw 0 rgba(255,255,255,.25); }
.k5 .bezel { position: relative; border-radius: 4.5cqw; padding: 6cqw 9cqw; background: linear-gradient(145deg, #55555a, #2c2c2f);
  box-shadow: inset 0 .3cqw 0 rgba(255,255,255,.12), 0 .6cqw 1.2cqw rgba(0,0,0,.6); }
.k5 canvas { border: .9cqw solid #0d0d0e; border-radius: 2cqw; }
.k5 .screw { position: absolute; width: 4.2cqw; height: 4.2cqw; border-radius: 50%;
  background: radial-gradient(circle at 40% 35%, #d9d2c3, #8b8476 55%, #4b463e); box-shadow: 0 .2cqw .4cqw rgba(0,0,0,.6); }
.k5 .screw:nth-of-type(1) { left: 2cqw; top: 2cqw; } .k5 .screw:nth-of-type(2) { right: 2cqw; top: 2cqw; }
.k5 .screw:nth-of-type(3) { left: 2cqw; bottom: 2cqw; } .k5 .screw:nth-of-type(4) { right: 2cqw; bottom: 2cqw; }
.k5 .upper { display: grid; grid-template-columns: 21cqw 1fr; gap: 3cqw 4cqw; align-items: center; margin-top: 3.5cqw; }
.k5 .plate { height: 11cqw; border-radius: 2.2cqw; background: #0c0c0d; color: #e4e4e4; display: flex; align-items: center;
  justify-content: center; font-style: italic; font-weight: 700; font-size: 4.2cqw; letter-spacing: .06em; white-space: pre;
  box-shadow: inset 0 .3cqw 0 rgba(255,255,255,.06); }
.k5 .bar { height: 7cqw; border-radius: 3.5cqw; background: linear-gradient(#1d1d1f, #151516);
  box-shadow: inset 0 .5cqw 1cqw rgba(0,0,0,.8), 0 .3cqw 0 rgba(255,255,255,.05); }
.k5 .key { gap: .9cqw; color: #f3f3f3; background: #0f0f10; border: .5cqw solid #48484d; border-radius: 3.6cqw;
  box-shadow: 0 .6cqw 0 #000, inset 0 .3cqw 0 rgba(255,255,255,.08); }
.k5 .key.down { box-shadow: 0 .1cqw 0 #000; }
.k5 .key.m { height: 11cqw; } .k5 .key.m .main { font-size: 6.6cqw; font-weight: 800; font-style: italic; }
.k5 .key.arrow { height: 10cqw; width: 14cqw; } .k5 .key.arrow .main { font-size: 4cqw; }
.k5 .key.exit { height: 8.5cqw; } .k5 .key.exit .main { font-size: 3.6cqw; font-weight: 800; font-style: italic; }
.k5 .letter { position: absolute; right: 1.2cqw; bottom: 1.2cqw; padding: 0 .5cqw; border-radius: .5cqw; background: #ececec;
  color: #111; font-size: 2.3cqw; font-weight: 700; line-height: 1.25; }
.k5 .pad { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.4cqw; margin-top: 1cqw; }
:host([keypad="off"]) .k5 .upper { display: block; }   /* (no keys: the nameplate alone, full width) */
:host([keypad="off"]) .k5 .upper .key, :host([keypad="off"]) .k5 .upper .bar { display: none; }
.k5 .knob { box-shadow: inset 0 -1.3cqw 0 #ee8a24, inset 0 .4cqw 0 rgba(255,255,255,.12); }   /* the K5's orange trim */
.k5 .pad .key { height: 11cqw; }
.k5 .pad .main { font-size: 6cqw; font-weight: 500; }
.k5 .sub { font-size: 2.5cqw; white-space: pre-line; text-align: center; display: inline-flex; align-items: center; gap: .3cqw; }
.k5 .lock { width: 2.2cqw; height: 2.6cqw; fill: currentColor; }
`,
};

// ---- src/skins/workbench.js ----
// skin="workbench": the app bench's look - a dark rounded body, a speaker grille, orange function labels under
// the digits, a phone-style 3 x 4 keypad, an orange PTT. The model sets the arrows and labels.



const workbench = {
  banner: (model) => MODELS[model].name,
  html: (model, o) => `
  <div class="radio bench ${model}">${SIDE_KEYS}
    <div class="body">
      <div class="crown">${FLASH_FLAT}<div class="grille">${'<i></i>'.repeat(6)}</div>${KNOB_FLAT}</div>
      <div class="brand"><span class="banner">${esc(o.banner)}</span><span class="right">${LEDS}<span class="fw">${esc(o.firmware)}</span></span></div>
      <div class="bezel"><canvas part="lcd"></canvas></div>
      <div class="nav">${keys(model, NAV, { style: 'stack' })}</div>
      <div class="pad">${keys(model, PAD_3, { style: 'stack' })}</div>
    </div>
  </div>`,
  css: SIDE_TABS_CSS + FLAT_CTLS_CSS + `
.bench { font-family: "Barlow Condensed", "Roboto Condensed", "Arial Narrow", system-ui, sans-serif;
  --uv-ctl-bg: #2c2e32; --uv-ctl-border: #46484e; --uv-ctl-fg: #d9d9d9; --uv-ctl-on: #f3c24a; --uv-ctl-h: 6.4cqw; }
.bench .crown { display: flex; align-items: center; gap: 3cqw; margin-bottom: 5cqw; }
.bench .crown .grille { flex: 1; margin-bottom: 0; }
.bench .crown .grille i { width: 100%; }
.bench .side-key { background: linear-gradient(90deg, #2e3034, #44464c); color: #d9d9d9; box-shadow: -.4cqw .6cqw 1cqw rgba(0,0,0,.4); }
.bench .ptt { top: 46cqw; height: 25cqw; background: linear-gradient(90deg, #d8891c, #f3a73a); color: #3b2406; }
.bench .s1 { top: 75cqw; height: 13cqw; }
.bench .s2 { top: 91cqw; height: 13cqw; }
.bench .body { padding: 7cqw 5cqw 6cqw; border-radius: 11cqw 11cqw 9cqw 9cqw; background: linear-gradient(#34363b, #26282c);
  box-shadow: 0 2cqw 5cqw rgba(0,0,0,.45), inset 0 .4cqw 0 rgba(255,255,255,.06); }
.bench .grille { display: grid; gap: 1.5cqw; justify-items: center; margin-bottom: 5cqw; }
.bench .grille i { display: block; width: 60%; height: .9cqw; border-radius: 1cqw; background: #101113; box-shadow: 0 .2cqw 0 rgba(255,255,255,.05); }
.bench .brand { display: flex; align-items: center; justify-content: space-between; margin: 0 1cqw 2.5cqw; font-weight: 700;
  font-size: 3.6cqw; color: #ececec; white-space: pre; }
.bench .brand .right { display: flex; align-items: center; gap: 1.5cqw; }
.bench .fw { color: #f0a330; font-size: 3cqw; }
.bench .bezel { background: #121315; border-radius: 3.2cqw; padding: 2.6cqw 4.6cqw; box-shadow: inset 0 .4cqw 1cqw rgba(0,0,0,.6); }
.bench canvas { border-radius: .8cqw; }
.bench .nav { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.4cqw; margin-top: 4.5cqw; }
.bench .pad { display: grid; grid-template-columns: repeat(3, 1fr); gap: 2.4cqw; margin-top: 2.8cqw; }
.bench .key { flex-direction: column; border-radius: 3cqw; color: #f2f2f2; font-weight: 700;
  background: linear-gradient(#46484e, #37393e); box-shadow: 0 .6cqw 0 #1b1c1f, inset 0 .3cqw 0 rgba(255,255,255,.07); }
.bench .key.down { box-shadow: 0 .1cqw 0 #1b1c1f; }
.bench .nav .key { height: 9.5cqw; font-size: 3.6cqw; }
.bench .pad .key { height: 13.5cqw; }
.bench .pad .main { font-size: 5.4cqw; }
.bench .sub { margin-top: .9cqw; font-size: 2.5cqw; color: #f0a330; letter-spacing: .04em; white-space: nowrap; text-transform: uppercase;
  display: inline-flex; align-items: center; gap: .4cqw; }
.bench .abc { position: absolute; top: 1.1cqw; right: 1.8cqw; font-size: 2.3cqw; font-weight: 600; color: #a9acb2; letter-spacing: .03em; }
.bench .chevron { display: block; width: 2.6cqw; height: 4.2cqw; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round; }
.bench .lock { width: 1.8cqw; height: 2.2cqw; fill: currentColor; }
`,
};

// ---- src/skins/minimal.js ----
// skin="minimal": no radio body - the screen and the keypad side by side, flat, for tools that embed it
// (UV Studio's viewer, esp-console's Radio tab). Colours from CSS variables, so the host's theme sets them:
//   --uv-panel-bg, --uv-key-bg, --uv-key-fg, --uv-key-sub, --uv-key-border, --uv-ptt-bg, --uv-ptt-fg
// Default width 560px (--uv-radio-width).


const minimal = {
  banner: () => '',
  html: (model, o) => `
  <div class="radio min ${model}">
    <div class="screen">
      <div class="lcd"><canvas part="lcd"></canvas></div>
      <div class="row">${LEDS}${SIDE_KEYS}${FLASH_FLAT}${KNOB_FLAT}<span class="fw">${esc(o.firmware || o.banner)}</span></div>
    </div>
    <div class="keypad">
      <div class="nav">${keys(model, NAV, { style: 'stack' })}</div>
      <div class="pad">${keys(model, PAD_4, { style: 'stack' })}</div>
    </div>
  </div>`,
  css: FLAT_CTLS_CSS + `
:host { width: var(--uv-radio-width, 560px); }
.min { --uv-ctl-bg: var(--uv-key-bg, #2c3237); --uv-ctl-border: var(--uv-key-border, #3b4249); --uv-ctl-fg: var(--uv-key-fg, #e9ecef); }
.min { display: grid; grid-template-columns: 1.15fr 1fr; gap: 2.6cqw; align-items: start; padding: 2cqw; border-radius: 2cqw;
  background: var(--uv-panel-bg, #1d2124); font-family: system-ui, "Segoe UI", sans-serif; color: var(--uv-key-fg, #e9ecef); }
:host([keypad="off"]) .min { grid-template-columns: 1fr; }
.min .lcd { padding: 1.2cqw; border-radius: 1.4cqw; background: #0c0d0e; }
.min canvas { border-radius: .4cqw; }
.min .row { display: flex; align-items: center; gap: 1.4cqw; margin-top: 1.8cqw; min-height: 5.4cqw; }
.min .leds { display: flex; }
.min .side { display: flex; gap: 1.2cqw; }
.min .side-key { height: 5.4cqw; padding: 0 2.2cqw; border-radius: 2.7cqw; display: flex; align-items: center;
  font-size: 1.9cqw; font-weight: 600; letter-spacing: .08em; background: var(--uv-key-bg, #2c3237); color: var(--uv-key-fg, #e9ecef);
  border: .2cqw solid var(--uv-key-border, #3b4249); }
.min .side-key.ptt { background: var(--uv-ptt-bg, #f0a330); color: var(--uv-ptt-fg, #2a1a03); border-color: transparent; }
.min .side-key.down { filter: brightness(1.25); }
.min .fw { margin-left: auto; font-size: 1.9cqw; color: var(--uv-key-sub, #9aa4ad); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.min .nav, .min .pad { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1.2cqw; }
.min .pad { margin-top: 1.2cqw; }
.min .key { flex-direction: column; gap: .3cqw; border-radius: 1.2cqw; background: var(--uv-key-bg, #2c3237);
  border: .2cqw solid var(--uv-key-border, #3b4249); color: var(--uv-key-fg, #e9ecef); }
.min .key.down { transform: none; filter: brightness(1.35); }
.min .nav .key { height: 6.2cqw; font-size: 2.1cqw; font-weight: 600; }
.min .pad .key { height: 7.6cqw; }
.min .pad .main { font-size: 3.2cqw; font-weight: 500; }
.min .sub { font-size: 1.5cqw; color: var(--uv-key-sub, #9aa4ad); white-space: nowrap; display: inline-flex; align-items: center; gap: .3cqw; }
.min .abc { position: absolute; top: .4cqw; right: .6cqw; font-size: 1.3cqw; color: var(--uv-key-sub, #9aa4ad); opacity: .85; }
.min .chevron { display: block; width: 1.6cqw; height: 2.6cqw; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round; }
.min .lock { width: 1.2cqw; height: 1.5cqw; fill: currentColor; }
`,
};

// ---- src/skins/index.js ----
// The skins <uv-radio skin="..."> can wear. registerSkin() adds one (or replaces one by name) - a skin is
// { banner(model) -> default banner text, html(model, { firmware, banner }) -> markup, css } (see parts.js).




const SKINS = new Map([['real', real], ['workbench', workbench], ['minimal', minimal]]);

function registerSkin(name, skin) {
  SKINS.set(name, skin);
}

// ---- src/links/f4hwn-viewer.js ----
// F4HWN's viewer protocol (UV Studio's Live Viewer, k5viewer) over a Web Serial port: the radio's screen in,
// keys out. Works with F4HWN firmware and with ours on the UV-K1 (app/live_view.c).
//
//   host -> radio   55 AA 00 00            keep-alive: frames keep coming while it does
//                   AA 55 03 <key code>    a short press      AA 55 04 <key code>  a long press
//   radio -> host   [F0|flags] AA 55 02 <length, big-endian> <blocks: <k> <8 bytes>> 0A
//                   blocks in F4HWN's row order (uv-radio's applyRowBlocks); newer F4HWN puts a F0|flags byte
//                   first (bit 1 red LED, bit 2 green LED) and sends other frame types (05 / 06: its RF log),
//                   skipped here
//
// Events: 'frame' { blocks: Uint8Array, leds: { red, green } | null }, 'close' { error }.

const KEEPALIVE = Uint8Array.of(0x55, 0xaa, 0x00, 0x00);
const KEEPALIVE_MS = 500;
const MAX_FRAME = 128 * 9;

class F4hwnViewerLink extends EventTarget {
  #port;
  #writer = null;
  #reader = null;
  #timer = 0;
  #buf = new Uint8Array(0);
  #flags = null;
  #closing = false;

  constructor(port) {
    super();
    this.#port = port;
  }

  /** Asks the user for a port (a click's handler: Web Serial needs one). */
  static async request(filters = []) {
    return new F4hwnViewerLink(await navigator.serial.requestPort({ filters }));
  }

  get port() { return this.#port; }
  get open() { return !!this.#writer; }

  async connect({ baudRate = 38400 } = {}) {
    await this.#port.open({ baudRate });
    this.#closing = false;
    this.#writer = this.#port.writable.getWriter();
    this.#timer = setInterval(() => this.#write(KEEPALIVE), KEEPALIVE_MS);
    await this.#write(KEEPALIVE);
    this.#readLoop();
  }

  /** A key press: the firmware's key code (keys.js KEY); long: held past the long-press time. Never PTT. */
  async sendKey(code, long = false) {
    if (code === 16) throw new Error('PTT is not sent over the viewer protocol');
    await this.#write(Uint8Array.of(0xaa, 0x55, long ? 0x04 : 0x03, code));
  }

  /** Stops and closes the port (the read loop's end does it: the port really closed when this resolves). */
  async close() {
    this.#closing = true;
    try { await this.#reader?.cancel(); } catch { /* (already gone) */ }
    await this.#loop;
  }

  #loop = null;

  async #write(bytes) {
    try {
      await this.#writer?.write(bytes);
    } catch {
      this.#closing = true;   // (the port's gone: the read loop ends too)
      try { await this.#reader?.cancel(); } catch { /* */ }
    }
  }

  #readLoop() {
    this.#loop = (async () => {
      let error = null;
      try {
        while (this.#port.readable && !this.#closing) {
          this.#reader = this.#port.readable.getReader();
          try {
            for (;;) {
              const { value, done } = await this.#reader.read();
              if (done) break;
              if (value?.length) this.#take(value);
            }
          } finally {
            this.#reader.releaseLock();
            this.#reader = null;
          }
        }
      } catch (e) {
        error = e;
      }
      clearInterval(this.#timer);
      try { this.#writer?.releaseLock(); } catch { /* */ }
      this.#writer = null;
      try { await this.#port.close(); } catch { /* (unplugged: nothing to close) */ }
      this.dispatchEvent(new CustomEvent('close', { detail: { error: this.#closing ? null : error } }));
    })();
  }

  #take(chunk) {
    const b = new Uint8Array(this.#buf.length + chunk.length);
    b.set(this.#buf);
    b.set(chunk, this.#buf.length);
    let i = 0;
    while (i + 5 <= b.length) {
      if (b[i] !== 0xaa || b[i + 1] !== 0x55) {
        if ((b[i] & 0xf0) === 0xf0 && b[i + 1] === 0xaa) this.#flags = b[i] & 0x0f;   // (newer F4HWN's state byte)
        i++;
        continue;
      }
      const type = b[i + 2], len = (b[i + 3] << 8) | b[i + 4];
      if (len > 4096) { i++; continue; }   // (not a header)
      if (i + 5 + len + 1 > b.length) break;   // (the rest to come)
      if (b[i + 5 + len] !== 0x0a) { i++; continue; }
      if (type === 0x02 && len % 9 === 0 && len <= MAX_FRAME) {
        const leds = this.#flags === null ? null : { red: !!(this.#flags & 2), green: !!(this.#flags & 4) };
        this.dispatchEvent(new CustomEvent('frame', { detail: { blocks: b.slice(i + 5, i + 5 + len), leds } }));
      }
      this.#flags = null;
      i += 5 + len + 1;
    }
    this.#buf = b.slice(i);
    if (this.#buf.length > 8192) this.#buf = new Uint8Array(0);   // (no frame in sight: drop it)
  }
}

// ---- src/uv-radio.js ----
// <uv-radio>: a Quansheng UV-K1 / UV-K5 front panel - the 128 x 64 LCD and the keypad - as a web component.
// It draws what it is given and reports the keys pressed; it talks to no radio itself (a link does: an
// F4HWN viewer link, an AT link, an emulator - see links/).
//
//   <uv-radio model="k1|k5" skin="real|workbench|minimal" palette="grey|orange|olive|white" banner="..."
//             firmware="..." led="rx|tx" backlight="off" disabled>
//
//   model   the keys and their printed labels (keys.js MODELS)
//   skin    how the panel is drawn (skins/): real - the radio as it looks; workbench - the app bench's;
//           minimal - the screen and keypad side by side, no body (registerSkin() adds others)
//   banner  the nameplate's text (default per skin and model: the K1's "UV-KUI | UV-K1")
//   firmware a label's text (the K1's strip under the screen, the K5's top, the workbench's brand row)
//   led     "rx", "tx" or both ("rx tx"): the LEDs lit
//   plugged  on USB power: the blue LED lit (it's the charger's own, so it stays lit with power="off")
//   battery="extended"  the K1/K5 with the long battery pack (the real skin's body: deeper at the bottom)
//   volume  the knob, 0..100 (default 50) - turned on the real skin by the wheel or a drag; to 0: off
//   power="off"  the radio off: a blank, dark LCD, LEDs out, keys dead (the knob sets it; a host may too)
//   flashlight="on|blink|sos"  the light on top (the real skin; a click on it toggles on / off)
//   backlight="off"  the glass unlit (drawn on the canvas: a screenshot of el.lcdCanvas has it)
//   invert  light dots on a dark panel;  grid="off"  no gaps between the dots;  smooth  dots fade like an LCD's,
//           and the colours change gradually (the backlight, the palette)
//   (the dots are 4:5, taller than wide, as on the radio - the screen 1.6:1, UV Studio's shape)
//   controls="off|readonly"  the knob and the flashlight: off - not shown (the real skin keeps its antenna);
//           readonly - shown, but they follow volume / power / flashlight as the host sets them, and clicks,
//           drags and the wheel do nothing (an embedded viewer mirroring a radio or an emulator)
//   keypad="off"  no keys at all (front, PTT, side): a screen-only panel - the screen, LEDs, labels, knob and
//           flashlight stay; no key events (PC keys either)
//   ptt="off"  the PTT key shown greyed and inert (a link that can't key the radio)
//   keyboard="off"  no PC keyboard handling (a host with its own global key map)
//
//   el.setScreen(bytes)        the whole screen: 1024 bytes in the display's own order (lcd.js)
//   el.applyBlocks(payload)    changed blocks in that order: <k> <8 bytes> ... (our firmware's SCREEN topic)
//   el.applyRowBlocks(payload) changed blocks in F4HWN's viewer order (rows)
//   el.clearScreen()
//   el.screen                  the buffer (live; call el.redraw() after changing it)
//
// Events (bubbling, composed):
//   uv-key      { key, code, long }  a press: long once held 500 ms (fired then, while still held), else
//                                    short on release. Shift held on a PC key: long at once.
//   uv-keydown  { key, code }        pressed (every key, PTT too) - for links that forward holds as they are
//   uv-keyup    { key, code }        released
//   uv-ptt      { down }             the PTT key (never a uv-key: a link decides whether to transmit)
//   uv-volume   { volume }           the knob turned (0..100)
//   uv-power    { on }               the knob turned to / up from 0 (or clicked)
//   uv-flashlight { on }             the flashlight clicked
//
// key: '0'-'9', MENU, UP, DOWN, EXIT, STAR, F, SIDE1, SIDE2, PTT; code: the firmware's key code (keys.js).




const BLANK = new Uint8Array(BYTES);
const LONG_MS = 500;   // (the firmware's long press: 400 ms - this held past it)

// what every skin shares: the host, buttons, the LCD canvas, LEDs, a key's pressed look
const BASE = `
:host { display: inline-block; width: var(--uv-radio-width, 340px); container-type: inline-size;
  outline: none; -webkit-tap-highlight-color: transparent; }
:host(:focus-visible) .radio { outline: var(--uv-radio-focus-ring, .6cqw solid #5aa0ff); outline-offset: .8cqw; border-radius: 3cqw; }
* { box-sizing: border-box; }
.radio { position: relative; user-select: none; -webkit-user-select: none; touch-action: none; }
button { all: unset; box-sizing: border-box; cursor: pointer; touch-action: none; }
:host([disabled]) button { cursor: not-allowed; }
:host([disabled]) .key, :host([disabled]) .side-key { opacity: .55; }
canvas { display: block; width: 100%; height: auto; image-rendering: pixelated; }
:host([controls="off"]) [data-ctl] { display: none; }
:host([controls="readonly"]) [data-ctl] { cursor: default; }
:host([ptt="off"]) [data-key="PTT"] { opacity: .45; cursor: not-allowed; }
:host([keypad="off"]) .nav, :host([keypad="off"]) .pad, :host([keypad="off"]) .keypad, :host([keypad="off"]) .side-key { display: none; }
:host([power="off"]) canvas { filter: brightness(.42) saturate(.25); }
:host([power="off"]) .leds .led.rx, :host([power="off"]) .leds .led.tx { opacity: 0; }
:host([power="off"]) .key, :host([power="off"]) .side-key { cursor: default; }
/* the LEDs: one frosted lens, the three dies under it - each lit one adds its light (screen blend), so red and
   green together read amber, any with blue paler; the glow spills past the lens */
.lens { position: relative; display: inline-block; width: 2.2cqw; height: 2.2cqw; border-radius: 50%; margin-right: 1cqw;
  background: radial-gradient(circle at 38% 32%, #55575c, #2b2c30 70%); isolation: isolate;
  box-shadow: inset 0 .2cqw .4cqw rgba(0,0,0,.65), 0 0 0 .15cqw rgba(0,0,0,.35); }
.lens::after { content: ''; position: absolute; inset: 0; border-radius: 50%; pointer-events: none;
  background: radial-gradient(circle at 35% 30%, rgba(255,255,255,.55), rgba(255,255,255,0) 45%); }
.led { position: absolute; inset: 0; border-radius: 50%; opacity: 0; mix-blend-mode: screen; transition: opacity 60ms;
  background: radial-gradient(circle, var(--c) 0 38%, color-mix(in srgb, var(--c) 55%, transparent) 70%, transparent 100%);
  box-shadow: 0 0 1.6cqw .2cqw var(--c); }
.led.rx { --c: #2bff4a; }
.led.tx { --c: #ff2a1a; }
.led.chg { --c: #2f6bff; }
:host([led~="rx"]) .led.rx, :host([led~="tx"]) .led.tx, :host([plugged]) .led.chg { opacity: 1; }
/* with the red: the green die weaker in the mix (the radio's reads amber, not yellow) */
:host([led~="rx"][led~="tx"]) .led.rx { opacity: .6; }
.key { position: relative; display: flex; align-items: center; justify-content: center; }
.key.down { transform: translateY(.5cqw); filter: brightness(1.2); }
.main, .sub { line-height: 1; }
`;

class UvRadioElement extends HTMLElement {
  static observedAttributes = ['model', 'skin', 'palette', 'firmware', 'banner', 'battery', 'invert', 'grid', 'smooth',
    'backlight', 'volume', 'power', 'flashlight', 'keypad'];
  #lastVolume = 50;   // (the knob clicked back on: where it was)

  #buf = new Uint8Array(BYTES);
  #lcd = null;
  #sizes = null;
  #presses = new Map();   // pointer / PC key id -> { key, el, long, timer }
  #raf = 0;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.addEventListener('pointerdown', (e) => {
      const ctl = e.target.closest?.('[data-ctl]');
      if (ctl) {
        if (e.button <= 0 && this.#controlsLive) { e.preventDefault(); this.#control(ctl, e); }
        return;
      }
      const b = e.target.closest?.('[data-key]');
      if (!b || e.button > 0) return;
      e.preventDefault();
      try { b.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer (tests, scripts): none to capture */ }
      this.focus({ preventScroll: true });
      this.#press('p' + e.pointerId, b.dataset.key, false);
    });
    root.addEventListener('pointerup', (e) => this.#release('p' + e.pointerId, false));
    root.addEventListener('pointercancel', (e) => this.#release('p' + e.pointerId, true));
    root.addEventListener('contextmenu', (e) => e.preventDefault());   // (a long touch: no menu)
    root.addEventListener('wheel', (e) => {   // the knob: the wheel turns it
      if (!e.target.closest?.('[data-ctl="knob"]') || !this.#controlsLive) return;
      e.preventDefault();
      this.#setVolume(this.volume + (e.deltaY < 0 ? 5 : -5));
    }, { passive: false });
    this.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey || this.getAttribute('keyboard') === 'off') return;
      const key = keyFromKeyboard(e, this.model);
      if (!key) return;
      e.preventDefault();
      if (!e.repeat) this.#press('k' + e.code, key, e.shiftKey);
    });
    this.addEventListener('keyup', (e) => this.#release('k' + e.code, false));
    this.addEventListener('blur', () => {
      for (const id of [...this.#presses.keys()]) if (id[0] === 'k') this.#release(id, false);
    });
  }

  connectedCallback() {
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    if (!this.#lcd) this.#render();
  }

  disconnectedCallback() {
    for (const id of [...this.#presses.keys()]) this.#release(id, true);
  }

  attributeChangedCallback(name, before, now) {
    if (name === 'volume') this.style.setProperty('--uv-vol', String(this.volume));   // (the knob's ridges turn)
    if (!this.#lcd || before === now) return;
    if (name === 'flashlight' || name === 'volume') return;   // (CSS only)
    if (name === 'keypad') {
      for (const id of [...this.#presses.keys()]) this.#release(id, true);   // (CSS hides the keys)
    } else if (name === 'power') {
      for (const id of [...this.#presses.keys()]) this.#release(id, true);
      this.redraw();
    } else if (name === 'palette') {
      this.#lcd.setPalette(this.palette);
      this.redraw();
    } else if (name === 'invert' || name === 'grid' || name === 'smooth' || name === 'backlight') {
      this.#lcd.setOptions(this.#lcdOptions());
      this.redraw();
    } else this.#render();   // (model, skin, texts, battery: the panel again - the screen kept)
  }

  get model() { return this.getAttribute('model') === 'k5' ? 'k5' : 'k1'; }
  set model(v) { this.setAttribute('model', v); }
  get skin() { const s = this.getAttribute('skin'); return s && SKINS.has(s) ? s : 'real'; }
  set skin(v) { v ? this.setAttribute('skin', v) : this.removeAttribute('skin'); }
  get palette() { return this.getAttribute('palette') || MODELS[this.model].palette; }
  set palette(v) { v ? this.setAttribute('palette', v) : this.removeAttribute('palette'); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(v) { this.toggleAttribute('disabled', !!v); }
  /** On USB power: the blue LED. */
  get plugged() { return this.hasAttribute('plugged'); }
  set plugged(v) { this.toggleAttribute('plugged', !!v); }

  /** The knob, 0..100 (0: off). */
  get volume() { const v = parseInt(this.getAttribute('volume') ?? '50', 10); return Number.isNaN(v) ? 50 : Math.max(0, Math.min(100, v)); }
  set volume(v) { this.setAttribute('volume', String(Math.round(v))); }
  get power() { return this.getAttribute('power') !== 'off'; }
  set power(on) { on ? this.removeAttribute('power') : this.setAttribute('power', 'off'); }

  get screen() { return this.#buf; }
  /** The LCD's canvas (as drawn: a screenshot's - canvas.toBlob). */
  get lcdCanvas() { return this.shadowRoot.querySelector('canvas'); }
  /** The knob and flashlight answer the user (controls="off" / "readonly": the host alone sets them). */
  get #controlsLive() { const c = this.getAttribute('controls'); return c !== 'off' && c !== 'readonly'; }

  setScreen(bytes) {
    this.#buf.set(bytes.length > BYTES ? bytes.subarray(0, BYTES) : bytes);
    this.redraw();
  }

  applyBlocks(payload) {
    applyPageBlocks(this.#buf, payload);
    this.redraw();
  }

  applyRowBlocks(payload) {
    for (let i = 0; i + 9 <= payload.length; i += 9)
      if (payload[i] < 128) setRowBlock(this.#buf, payload[i], payload.subarray(i + 1, i + 9));
    this.redraw();
  }

  clearScreen() {
    this.#buf.fill(0);
    this.redraw();
  }

  redraw() {
    if (this.#raf || !this.#lcd) return;
    this.#raf = requestAnimationFrame((t) => {
      this.#raf = 0;
      if (this.#lcd.draw(this.#shown(), t)) this.redraw();   // (smooth: still fading)
    });
  }

  #shown() { return this.power ? this.#buf : BLANK; }   // (off: the LCD shows nothing; the buffer kept)

  /** The knob to v (0..100): 0 turns the radio off, up from 0 on - uv-volume { volume }, uv-power { on }. */
  #setVolume(v) {
    v = Math.max(0, Math.min(100, Math.round(v)));
    const was = this.volume;
    if (v === was) return;
    this.volume = v;
    if (v) this.#lastVolume = v;
    this.#emit('uv-volume', { volume: v });
    if (!v !== !was) {
      this.power = v > 0;
      this.#emit('uv-power', { on: v > 0 });
    }
  }

  /** The skin's controls (data-ctl): the knob turned by dragging, clicked on / off; the flashlight clicked. */
  #control(el, e) {
    if (el.dataset.ctl === 'flashlight') {
      if (!this.power) return;
      const on = !this.hasAttribute('flashlight') || this.getAttribute('flashlight') === 'off';
      on ? this.setAttribute('flashlight', 'on') : this.removeAttribute('flashlight');
      this.#emit('uv-flashlight', { on });
      return;
    }
    if (el.dataset.ctl !== 'knob') return;
    try { el.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
    const x0 = e.clientX, y0 = e.clientY, v0 = this.volume, px = this.getBoundingClientRect().width / 100;   // (1 cqw)
    let moved = false;
    const move = (m) => {
      const d = ((y0 - m.clientY) + (m.clientX - x0)) / px;   // up or right turns it up: a cqw a step
      if (Math.abs(d) >= 1) moved = true;
      if (moved) this.#setVolume(v0 + d * 2);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (!moved) this.#setVolume(this.volume ? 0 : this.#lastVolume);   // a click: off / on
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  #lcdOptions() {
    return { invert: this.hasAttribute('invert'), grid: this.getAttribute('grid') !== 'off', smooth: this.hasAttribute('smooth'),
      backlight: this.getAttribute('backlight') !== 'off' };
  }

  #render() {
    for (const id of [...this.#presses.keys()]) this.#release(id, true);
    const skin = SKINS.get(this.skin), model = this.model;
    const opts = {
      firmware: this.getAttribute('firmware') ?? '',
      banner: this.getAttribute('banner') ?? skin.banner?.(model) ?? MODELS[model].name,
      battery: this.getAttribute('battery') === 'extended' ? 'extended' : 'standard',
    };
    this.shadowRoot.innerHTML = `<style>${BASE}${skin.css}</style>${skin.html(model, opts)}`;
    const canvas = this.shadowRoot.querySelector('canvas');
    this.#sizes?.disconnect();
    this.#lcd = new LcdRenderer(canvas, { palette: this.palette, ...this.#lcdOptions() });
    this.#lcd.fit();
    this.#lcd.draw(this.#shown());
    this.#sizes = new ResizeObserver(() => {   // (drawn at its shown size: resized, zoomed - drawn again)
      if (this.#lcd.fit() && this.#lcd.draw(this.#shown())) this.redraw();   // (at once: a resized canvas is blank)
    });
    this.#sizes.observe(canvas);
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  #press(id, key, long) {
    if (this.disabled || !this.power || this.getAttribute('keypad') === 'off' || this.#presses.has(id)) return;
    if (key === 'PTT' && this.getAttribute('ptt') === 'off') return;
    const el = this.shadowRoot.querySelector(`[data-key="${key}"]`);
    el?.classList.add('down');
    const p = { key, el, long: false, timer: 0 };
    this.#presses.set(id, p);
    this.#emit('uv-keydown', { key, code: KEY[key] });
    if (key === 'PTT') {
      this.#emit('uv-ptt', { down: true });
      return;
    }
    const fireLong = () => {
      p.long = true;
      this.#emit('uv-key', { key, code: KEY[key], long: true });
    };
    if (long) fireLong();
    else p.timer = setTimeout(fireLong, LONG_MS);
  }

  #release(id, cancel) {
    const p = this.#presses.get(id);
    if (!p) return;
    this.#presses.delete(id);
    clearTimeout(p.timer);
    p.el?.classList.remove('down');
    if (p.key === 'PTT') this.#emit('uv-ptt', { down: false });
    else if (!p.long && !cancel) this.#emit('uv-key', { key: p.key, code: KEY[p.key], long: false });
    this.#emit('uv-keyup', { key: p.key, code: KEY[p.key] });
  }
}

if (!customElements.get('uv-radio')) customElements.define('uv-radio', UvRadioElement);

globalThis.UvKui = { KEY, KEY_NAMES, MODELS, keyFromKeyboard, WIDTH, HEIGHT, BYTES, PALETTES, PIXEL_ASPECT, lcdColors, LcdRenderer, getPixel, setPixel, applyPageBlocks, setRowBlock, F4hwnViewerLink, SKINS, registerSkin, UvRadioElement };
})();
