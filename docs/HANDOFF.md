# Handoff: continuing the UV-K1 app bench in a new session

Give this file (and the archive) to a new assistant session to carry on the
work on the emulator alone. The user's own apps are in `../user-apps/` and
have their own handoff.

## Who and how

- **User:** Georgi Dobrishinov, Plovdiv, Bulgaria; licensed radio amateur,
  Salesforce developer; works with the F4HWN firmware on the Quansheng UV-K1 /
  UV-K5 V3 and writes overlay apps for it.
- **Language:** talk with him in **Bulgarian**. Everything in the product (UI
  text, code, comments, docs) stays in **English**.
- **Deliverables:** every new version of the page is a single HTML file named
  `radio-emulator-vNN.html` plus a zip of the split sources
  (`radio-emulator-vNN.zip`). The current version is **v25**; continue with
  v25. A change that is only a test, with no change to the product, gets no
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
unzip uvk1-workspace-v27.zip && cd uvk1-workspace-v27/emulator
# the firmware, for rebuilding and for the reference tests
git clone https://github.com/armel/uv-k1-k5v3-firmware-custom fw
cd fw && git checkout 11035b83 && cmake --preset Fusion && cmake --build --preset Fusion && ./compile-app.sh all && cd ..
pip install pyelftools unicorn playwright && playwright install chromium
node tests/test_all.js                     # quick health check
```

Work in `web/` (separate files, open `web/index.html` directly or serve it),
then `python3 tools/bundle.py dist/radio-emulator-v28.html`. Bump the cache
name in `web/sw.js` and the title in README when the version changes.

## What exists (v28)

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

## The GitHub repository (release 5 of the KChat suite)

The bench is prepared as its own repository, `github.com/dobrishinov/uvk1-app-bench`: this folder
plus LICENSE (Apache-2.0 for the bench's own code; the firmware and the bundled apps are F4HWN's,
see NOTICE), `.github/workflows/tests.yml` (test_all, FSK collisions, the air) and the user guide
`docs/USER-GUIDE.md` / `USER-GUIDE.bg.md`. The KChat suite (`uvk1-kchat-suite`) finds the bench
when both are cloned side by side (its tests look for `../uvk1-app-bench/web`).
