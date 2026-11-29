# Handoff: continuing the UV-K1 app bench in a new session

Give this file to a new assistant session to carry on the work on the emulator
alone. This repository is public: github.com/dobrishinov/uvk1-app-bench, online
at https://dobrishinov.github.io/uvk1-app-bench/ (GitHub Pages). The user's own
apps are in their own repositories (uvk1-kchat-suite, uvk1-thermo), each with
its own hand-off.

## Who and how

- **User:** Georgi Dobrishinov, Plovdiv, Bulgaria; licensed radio amateur,
  Salesforce developer; works with the F4HWN firmware on the Quansheng UV-K1 /
  UV-K5 V3 and writes overlay apps for it.
- **Language:** talk with him in **Bulgarian**. Everything in the product (UI
  text, code, comments, docs) stays in **English**.
- **Deliverables:** every new version of the page is a single HTML file named
  `radio-emulator-vNN.html` plus a zip of the split sources
  (`radio-emulator-vNN.zip`). The current version is **v29**; the next one is
  v30. A change that is only a test, with no change to the product, gets no
  new version.
- **Way of working he expects:** precise, checked answers; audits before
  claiming something works; reproduce a reported bug before fixing it, then
  show the before/after; run the test suites before shipping; say plainly what
  is approximate or not emulated. He likes an organised, intuitive,
  responsive UI (phone included), hover hints that say what and why, styled
  scrollbars.
- **Questions first when asked "just asking":** when he writes "само питам"
  (just asking), answer and do not change anything.

## Getting started

```sh
git clone https://github.com/dobrishinov/uvk1-app-bench && cd uvk1-app-bench
# the firmware, for rebuilding and for the reference tests
git clone https://github.com/armel/uv-k1-k5v3-firmware-custom fw
cd fw && git checkout 11035b83 && cmake --preset Fusion && cmake --build --preset Fusion && ./compile-app.sh all && cd ..
pip install pyelftools unicorn playwright && playwright install chromium
node tests/test_all.js                     # quick health check
```

Work in `web/` (separate files, open `web/index.html` directly or serve it),
then `python3 tools/bundle.py dist/radio-emulator-vNN.html` (remove the old
file). When the version changes: the cache name in `web/sw.js`, the file name in
README, docs/USER-GUIDE.md / .bg.md, docs/TESTING.md, the version at the bottom left of the page
(`#verTag` in web/index.html), the root `index.html`
(it opens `web/`, so only if that changes), docs/CHANGELOG.md.

## What exists (v29)

See README.md for the feature list and docs/ARCHITECTURE.md for the design.
In short: Thumb CPU checked against Unicorn; the loader and 101 services of
App API level 4; BK4819 incl. the FSK modem; full VFO with CTCSS/DCS,
modulation, bandwidth; external flash; virtual air with presets, tones, CW,
DTMF, audio files, microphone; several radios (tabs) on one air with a shared
clock; USB serial with terminal, KISS view and Web Serial bridge; realistic
speaker; waterfall; WAV and GIF recording; build-folder watcher; ELF symbols in
faults and profiler; service catalogue with live counts; app inspector and hex
view; UV Studio screen colours; installable PWA.

## Lessons (also: the BK4819's CRC flag is only right for 72-byte frames - model what the
hardware does, not what the datasheet implies) that cost time (do not repeat)

- **One clock for all tabs.** Use `performance.timeOrigin + performance.now()`
  (`VirtualAir.wallNow()`) for anything compared between tabs.
  `performance.now()` alone differs by the time between the tabs' openings.
- **The radio transmits on the BK4819's frequency registers**, not on the VFO:
  apps retune after `tx_set_params` (SMS for fun does).
- **Store a register before acting on it** in `bkWrite` (the FSK send reads
  REG_59 for the scramble bit).
- **Background tabs get few frames.** The frame loop catches up (1 s visible,
  3 s hidden); do not cap it lower, or radio-to-radio acknowledgements time out.
- **`app_beam_channel_t` offsets:** step is byte 21, band 23, scanlist 24,
  compander 25, name 26..41 (an early version had them wrong).
- **Compatibility mode** (`env.compat` in tests/test_compat.js) reproduces
  app_screenshot.py's simplifications exactly (registers as plain memory, stubs
  returning 0); keep new behaviour out of the compat path so the reference
  comparison stays at 48/50.
- **Test with the second tab opened later** than the first, with different
  callsigns, and both directions, for anything radio-to-radio.
- **Do not bundle the user's own apps** in `web/apps.js`: only the firmware
  repository's apps (tools/mkapps.py). His apps are installed or watched.

## Ideas not done yet (ask before starting)

- Verification against the real radio (K5Viewer screenshots of the same apps
  in the same conditions): the main open question about fidelity.
- The BK4819's own CTCSS / DCS / DTMF detector registers and interrupts (if an
  app reads them directly).
- K5Viewer protocol (UV Studio as a viewer of the bench) and the K-plug port.
- The firmware's main screen and menus (a full boot of the firmware with
  peripherals emulated): big; a separate mode, not a replacement.
- Launching apps from the main screen with F + shortcut.
- Bulgarian UI translation.

## Published

- The repository: github.com/dobrishinov/uvk1-app-bench (Apache-2.0 for the bench's own code; the
  firmware and the bundled apps are F4HWN's, see NOTICE). Releases: `v29` with
  `radio-emulator-v29.html` and `radio-emulator-v29.zip` (v28 before it).
- GitHub Pages: Settings -> Pages -> Deploy from a branch, `main`, `/ (root)`. The root `index.html`
  sends a visitor to `web/` (the split sources: an installable web app that also works offline, its
  service worker and manifest use relative paths); `.nojekyll` makes Pages serve the files as they are.
  Online: https://dobrishinov.github.io/uvk1-app-bench/ (and the single file at
  .../dist/radio-emulator-v29.html).
- `.github/workflows/tests.yml`: test_all, FSK collisions, the air. The KChat suite's and Thermo's own
  checks clone this repository and run their tests against `web/`, so a change here can break theirs:
  run their `tools/ci.sh` / `tests/test_thermo.js` too.

## The catalogs (v29)

`ui.js`, section "Add an app": the official list from GitHub's API
(`repos/armel/uv-k1-k5v3-firmware-custom/contents/archive/apps/v7.0.0`, 60 requests an hour without a
token) and the files from raw.githubusercontent.com, read and parsed in the page; the community list from
`raw.githubusercontent.com/armel/fusion-community/main/apps.json` (format 1: id, name, version, file,
sha256, api, author, description, published, screen = 1024 bytes of LCD in base64, source). Both are kept
in IndexedDB (`catalog-official`, `catalog-community`); offline the official list falls back to
`BUNDLED_APPS`. Update = remove the installed copy (matched by name) and install the new one. An app with
an API level above the firmware's (`radio.apiLevel`, 4) gets "needs newer firmware". The official cards' text and screens come from UV Studio's code: refresh them with
`python3 tools/mkcatinfo.py <clone of armel/armel.github.io>/uvstudio` (web/catinfo.js). When the bench's
firmware changes, change `CAT_FW`. A new radio starts empty (v29); tests install what they need with
`bench.addBuiltIn(name)`. UV Studio's own catalog code (for comparison): armel/armel.github.io,
`uvstudio/js/app-catalog.js`.
